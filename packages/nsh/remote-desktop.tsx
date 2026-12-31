import { cleanup, Clipboard, computed, effect, host, Image, keyboardFrame, lifecycle, pixelRatio, platform, reduceMotion, safeArea, Scroll, Text, untracked, View, type GestureResponderEvent, type InputRef, type JSX, type TouchPoint, type ViewRef, type ViewStyle } from 'nsh';
import { Button, Input } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import { Icon } from './Icon';
import { androidGlassFinish } from './glass-surface';
import { t } from './i18n';
import { createActive, createStorageSignal, createStore } from './kit';
import { native } from './runtime';
import { createDesktopGestures, projectDesktopCursor, type DesktopCursorState, type DesktopInteractionMode, type DesktopTransform, type DesktopViewport } from '../ui/src/lib/remote-desktop/gestures';
import { createRemoteDesktopFrameBuffer, createRemoteDesktopKeyboard, createRemoteDesktopSession, REMOTE_DESKTOP_W3C_KEY_CODES, remoteDesktopMessageKey, type RemoteDesktopFrameSlot, type RemoteDesktopInput, type RemoteDesktopState } from './remote-desktop-core';
import { decodeRemoteDesktopBarPlace, encodeRemoteDesktopBarPlace, nextRemoteDesktopOrientation, remoteDesktopBarCenter, remoteDesktopBarNearest, remoteDesktopBarVertical, remoteDesktopLocalPoint, remoteDesktopPageSize, remoteDesktopSafeArea, remoteDesktopUsesNativeOrientation, type RemoteDesktopBarPlace, type RemoteDesktopOrientation, type RemoteDesktopPoint } from './remote-desktop-geometry';
import { computeRecommendedVirtualViewport, detectRemoteDesktopDeviceKind, RemoteDesktopSurface, type RemoteDesktopQuality } from './remote-desktop-surface';
import { buildSwarmRemoteDesktopOpenPayload, listSwarmDesktopTargets, type SwarmDesktopTarget } from './swarm-desktop';

// The row over the keyboard carries the keys a phone keyboard lacks; Backspace and Return come from the keyboard itself.
const accessoryKeys = [{ key: 'Escape', label: 'esc' }, { key: 'Tab', label: 'tab' }, { key: 'ArrowLeft', label: '←' }, { key: 'ArrowDown', label: '↓' }, { key: 'ArrowUp', label: '↑' }, { key: 'ArrowRight', label: '→' }] as const;
const white = '#FFFFFF', barMargin = 8, barButtonStyle = { width: 38, height: 38 }, accessoryHeight = 48;
const barSurface = (): ViewStyle => platform.os === 'android' ? { backgroundColor: '#1C1C1E', borderWidth: 0.5, borderColor: 'rgba(255,255,255,0.14)', ...androidGlassFinish() } : { glassEffect: 'regular', backdropFilter: 'blur(20px)' };

type CursorSizeKey = 's' | 'm' | 'l';
const CURSOR_SIZES: Record<CursorSizeKey, number> = { s: 22, m: 28, l: 36 };
const CURSOR_SIZE_CYCLE: readonly CursorSizeKey[] = ['l', 'm', 's'];
const MODE_CYCLE: readonly DesktopInteractionMode[] = ['trackpad', 'cursor', 'drag'];
const QUALITY_CYCLE: readonly RemoteDesktopQuality[] = ['auto', 'high', 'saver'];

const MOD_SHIFT = 1;
const MOD_CTRL = 2;
const MOD_ALT = 4;
const MOD_META = 8;

type ModifierKeyDef = Readonly<{ bit: number; id: string; label: string }>;

const MAC_MODIFIERS: readonly ModifierKeyDef[] = [
  { bit: MOD_CTRL, id: 'ctrl', label: '⌃' },
  { bit: MOD_ALT, id: 'alt', label: '⌥' },
  { bit: MOD_META, id: 'meta', label: '⌘' },
  { bit: MOD_SHIFT, id: 'shift', label: '⇧' },
];

const WIN_MODIFIERS: readonly ModifierKeyDef[] = [
  { bit: MOD_CTRL, id: 'ctrl', label: 'Ctrl' },
  { bit: MOD_META, id: 'meta', label: 'Win' },
  { bit: MOD_ALT, id: 'alt', label: 'Alt' },
  { bit: MOD_SHIFT, id: 'shift', label: 'Shift' },
];

const cursorSvgCache = new Map<string, string>();
function localCursorSource(size: number, pressed: boolean): string {
  const key = `${size}:${pressed ? 1 : 0}`;
  const cached = cursorSvgCache.get(key);
  if (cached) return cached;
  const stroke = pressed ? '#38BDF8' : '#FFFFFF';
  const pulse = pressed
    ? '<circle cx="4.5" cy="3.5" r="3.4" fill="rgba(56,189,248,0.28)" stroke="#38BDF8" stroke-width="1.2" />'
    : '';
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 32 32">` +
    pulse +
    '<path d="M5 4.2 L5 26.2 L11.4 20.4 L15.5 28.4 L19.1 26.6 L15.1 18.8 L23.5 18.4 Z" fill="rgba(0,0,0,0.42)" transform="translate(1.2,1.6)" />' +
    `<path d="M4.2 3.2 L4.2 25.2 L10.6 19.4 L14.7 27.4 L18.3 25.6 L14.3 17.8 L22.7 17.4 Z" fill="#111114" stroke="${stroke}" stroke-width="2.4" stroke-linejoin="round" />` +
    '</svg>';
  const uri = 'data:image/svg+xml,' + encodeURIComponent(svg);
  cursorSvgCache.set(key, uri);
  return uri;
}

const cursorSizeIconCache = new Map<CursorSizeKey, string>();
function cursorSizeIconSource(size: CursorSizeKey): string {
  const cached = cursorSizeIconCache.get(size);
  if (cached) return cached;
  const scale = size === 's' ? 0.68 : size === 'm' ? 0.84 : 1.0;
  const tx = (1 - scale) * 3.5;
  const ty = (1 - scale) * 3.5;
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    `<g transform="translate(${tx.toFixed(1)},${ty.toFixed(1)}) scale(${scale.toFixed(2)})">` +
    '<path d="M4.5 3.5 L4.5 17.5 L8.6 13.7 L11.4 19.2 L13.8 18 L11 12.6 L16.2 12.3 Z" />' +
    '</g>' +
    '<path d="M16.5 4.5 H20 V8 M20 4.5 L15.5 9" stroke-width="1.6" />' +
    '</svg>';
  const uri = 'data:image/svg+xml,' + encodeURIComponent(svg);
  cursorSizeIconCache.set(size, uri);
  return uri;
}

const CHAR_TO_W3C_CODE: Record<string, string> = {
  ' ': 'Space',
  '-': 'Minus',
  '=': 'Equal',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '\\': 'Backslash',
  ';': 'Semicolon',
  "'": 'Quote',
  '`': 'Backquote',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
};

function charToW3cCode(ch: string): string | null {
  if (ch.length !== 1) return null;
  const upper = ch.toUpperCase();
  if (upper >= 'A' && upper <= 'Z') return `Key${upper}`;
  if (ch >= '0' && ch <= '9') return `Digit${ch}`;
  return CHAR_TO_W3C_CODE[ch] ?? null;
}

const BarButton = (props: { testID: string; label: string; disabled?: boolean; selected?: boolean; style?: ViewStyle; onPress: () => void; children: JSX.Element }) =>
  <Button testID={props.testID} class="rounded-full items-center justify-center" style={{ ...barButtonStyle, ...props.style }} disabled={props.disabled} selected={props.selected} accessibilityLabel={props.label} onPress={props.onPress}>{props.children}</Button>;

function RemoteDesktopKeyboard(props: { send: (value: RemoteDesktopInput) => void; activeModifiers: () => number; onConsumeModifiers: () => void; onBlur: () => void }) {
  let input: InputRef | null = null;
  const keyboard = createRemoteDesktopKeyboard(value => {
    const mods = props.activeModifiers();
    if (mods > 0 && value.type === 'text' && value.text.length === 1) {
      const code = charToW3cCode(value.text);
      if (code && REMOTE_DESKTOP_W3C_KEY_CODES.has(code)) {
        props.send({ type: 'keyEvent', action: 'down', code, modifiers: mods });
        props.send({ type: 'keyEvent', action: 'up', code, modifiers: mods });
        props.onConsumeModifiers();
        return;
      }
    }
    if (mods > 0 && value.type === 'key' && REMOTE_DESKTOP_W3C_KEY_CODES.has(value.key)) {
      props.send({ type: 'keyEvent', action: 'down', code: value.key, modifiers: mods });
      props.send({ type: 'keyEvent', action: 'up', code: value.key, modifiers: mods });
      props.onConsumeModifiers();
      return;
    }
    props.send(value);
  }, units => {
    input?.setSelection(0, units);
    input?.insertText('');
  });
  return <Input testID="remote-desktop-text" ref={v => { input = v; }} autoFocus caret={false}
    style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0.02, color: 'transparent', borderWidth: 0, padding: 0, backgroundColor: 'transparent' }}
    ios={{ keyboardAppearance: 'dark' }} autoCorrect={false} autoCapitalize="none" autoComplete="off" returnKeyType="default" submitBehavior="submit" accessibilityLabel={t('remoteDesktop.text')}
    onChange={e => keyboard.change(e.value)} onCompositionChange={e => keyboard.composition(e.composing)}
    onKeyPress={e => { if (e.key === 'Backspace') keyboard.key(e.key); }} onSubmit={() => keyboard.key('Enter')} onBlur={props.onBlur} />;
}

/** Mount in a full-screen native route, above the retained source tab/chat. No WebView. */
export function NativeRemoteDesktopPage(props: { scopeKey: string; active?: boolean; initialTarget?: SwarmDesktopTarget; onOrientationChange?: (orientation: RemoteDesktopOrientation | undefined) => void; onClose: () => void }) {
  const nativeOrientation = remoteDesktopUsesNativeOrientation(platform.os, host.params, Boolean(props.onOrientationChange)), alive = createActive(undefined, false), frameBuffer = createRemoteDesktopFrameBuffer();
  const [mode, setMode] = createStorageSignal<DesktopInteractionMode>('remote-desktop.mode', 'trackpad', {
    parse: raw => raw === 'cursor' || raw === 'drag' || raw === 'trackpad' ? raw : 'trackpad',
    serialize: v => v,
    debounceMs: 0,
  });
  const [cursorSize, setCursorSize] = createStorageSignal<CursorSizeKey>('remote-desktop.cursorSize', 'l', {
    parse: raw => raw === 's' || raw === 'm' || raw === 'l' ? raw : 'l',
    serialize: v => v,
    debounceMs: 0,
  });
  const [quality, setQuality] = createStorageSignal<RemoteDesktopQuality>('remote-desktop.quality', 'auto', {
    parse: raw => raw === 'auto' || raw === 'high' || raw === 'saver' ? raw : 'auto',
    serialize: v => v,
    debounceMs: 0,
  });
  const [folded, setFolded] = createStorageSignal<boolean>('remote-desktop.bar.folded', false, { parse: raw => raw === '1', serialize: v => v ? '1' : '0', debounceMs: 0 });
  const [uprightPlace, setUprightPlace] = createStorageSignal<RemoteDesktopBarPlace>('remote-desktop.bar.upright', decodeRemoteDesktopBarPlace(null, false), { parse: raw => decodeRemoteDesktopBarPlace(raw, false), serialize: encodeRemoteDesktopBarPlace, debounceMs: 0 });
  const [widePlace, setWidePlace] = createStorageSignal<RemoteDesktopBarPlace>('remote-desktop.bar.wide', decodeRemoteDesktopBarPlace(null, true), { parse: raw => decodeRemoteDesktopBarPlace(raw, true), serialize: encodeRemoteDesktopBarPlace, debounceMs: 0 });
  const [ui, setUi] = createStore({
    lockedOrientation: undefined as RemoteDesktopOrientation | undefined, state: { phase: 'connecting' } as RemoteDesktopState,
    owner: undefined as string | undefined, videoActive: false,
    slot0: undefined as string | undefined, slot1: undefined as string | undefined, visibleSlot: undefined as RemoteDesktopFrameSlot | undefined, activeSlot: undefined as RemoteDesktopFrameSlot | undefined,
    keyboard: false, modifiers: 0, rotation: 0, size: { width: 1, height: 1 }, region: { width: 1, height: 1 },
    transform: { scale: 1, x: 0, y: 0 } as DesktopTransform, cursor: { x: 0.5, y: 0.5, pressed: false } as DesktopCursorState,
    settling: false, measurementFailed: false, barSize: { width: 44, height: 44 }, dragged: null as RemoteDesktopPoint | null,
    swarmTargets: [] as readonly SwarmDesktopTarget[],
    selectedTarget: props.initialTarget as SwarmDesktopTarget | undefined,
    devicePickerOpen: false,
  });
  const framePatch = () => { const cur = frameBuffer.state; return { slot0: cur.slots[0]?.source, slot1: cur.slots[1]?.source, visibleSlot: cur.visible, activeSlot: cur.visible ?? cur.loading }; };

  let root: ViewRef | null = null, measured = false, pageOrigin = { x: 0, y: 0 }, measurement = 0;
  let initialPortrait: boolean | undefined, zoomed = false, lastPhase: RemoteDesktopState['phase'] = 'connecting';
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let moveFlushTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingMove: Extract<RemoteDesktopInput, { type: 'pointer' }> | undefined;
  let lastMoveSentAt = 0;
  let clipboardTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSentResizeKey = '';
  let lastResizePageWidth = 0;
  let lastLogicalLandscape: boolean | undefined;
  let barDrag: { start: RemoteDesktopPoint; touch: RemoteDesktopPoint; last: RemoteDesktopPoint; previous: RemoteDesktopPoint; at: number; previousAt: number } | undefined;
  let viewport: DesktopViewport = { width: 1, height: 1, remoteWidth: 1920, remoteHeight: 1080 };
  const pointers = new Set<number>();
  const clearPendingMove = () => {
    pendingMove = undefined;
    if (moveFlushTimer !== undefined) {
      clearTimeout(moveFlushTimer);
      moveFlushTimer = undefined;
    }
  };
  const cancelInteraction = (closeKeyboard = false) => { clearPendingMove(); pointers.clear(); gestures.cancel(); if (closeKeyboard) setUi({ keyboard: false, modifiers: 0 }); };

  const updateRemoteSize = (remoteWidth: number, remoteHeight: number) => {
    if (remoteWidth <= 0 || remoteHeight <= 0) return;
    const sameAspect = Math.abs(viewport.remoteWidth / viewport.remoteHeight - remoteWidth / remoteHeight) < 0.01;
    viewport = { ...viewport, remoteWidth, remoteHeight };
    if (!sameAspect && !pointers.size) gestures.reset();
  };

  const session = createRemoteDesktopSession({
    scopeKey: props.scopeKey,
    ...(props.initialTarget
      ? { hostId: props.initialTarget.hostId, swarmTarget: buildSwarmRemoteDesktopOpenPayload(props.initialTarget) }
      : {}),
    call: native,
    subscribe: listener => host.on('remoteDesktop.event', listener),
    preferVideo: true,
    cursorMode: untracked(mode) === 'trackpad' ? 'local' : 'host',
    quality: untracked(quality),
    onOwnerChange: nextOwner => {
      lastSentResizeKey = '';
      clearPendingMove();
      setUi({ owner: nextOwner, ...(nextOwner ? {} : { videoActive: false }) });
    },
    onClipboard: text => {
      void Clipboard.writeText(text).catch(() => {});
    },
    changed: value => {
      if (value.phase !== lastPhase && value.phase !== 'live') cancelInteraction(true);
      lastPhase = value.phase;
      if (value.frame) {
        updateRemoteSize(value.frame.width, value.frame.height);
      } else if (value.video) {
        updateRemoteSize(value.logicalWidth ?? value.video.width, value.logicalHeight ?? value.video.height);
      } else if (value.width && value.height) {
        updateRemoteSize(value.logicalWidth ?? value.width, value.logicalHeight ?? value.height);
      }
      frameBuffer.push(value.frame);
      setUi({ ...framePatch(), state: value, ...(value.video ? { videoActive: true } : value.phase !== 'live' ? { videoActive: false } : {}) });
    },
  });

  // Coalesce 120Hz touch move streams to ~60Hz while flushing discrete clicks/drags immediately.
  const dispatchInput = (value: RemoteDesktopInput) => {
    if (value.type === 'pointer' && value.action === 'move') {
      const now = Date.now();
      const wait = 16 - (now - lastMoveSentAt);
      if (wait <= 0 && moveFlushTimer === undefined) {
        lastMoveSentAt = now;
        pendingMove = undefined;
        void session.send(value);
        return;
      }
      pendingMove = value;
      if (moveFlushTimer === undefined) {
        moveFlushTimer = setTimeout(() => {
          moveFlushTimer = undefined;
          const next = pendingMove;
          pendingMove = undefined;
          if (!next || !alive()) return;
          lastMoveSentAt = Date.now();
          void session.send(next);
        }, Math.max(4, wait));
      }
      return;
    }
    if (value.type === 'pointer') {
      // Discrete pointer events (down/up/click/right) carry the exact final cursor coordinate.
      clearPendingMove();
    } else if (pendingMove) {
      const next = pendingMove;
      clearPendingMove();
      lastMoveSentAt = Date.now();
      void session.send(next);
    }
    void session.send(value);
  };

  const gestures = createDesktopGestures({
    viewport: () => viewport,
    mode,
    send: dispatchInput,
    onCursorChange: next => setUi('cursor', next),
    onHaptic: kind => {
      if ((platform.os !== 'ios' && platform.os !== 'android') || lifecycle() !== 'active') return;
      try {
        Haptics.impact(kind === 'press' ? 'medium' : kind === 'release' ? 'soft' : 'light');
      } catch {
        // Ignore haptics errors on unsupported test/headless runtimes.
      }
    },
    apply: (value, settle = false) => { setUi({ settling: settle, transform: value }); const next = value.scale > (zoomed ? 1.01 : 1.05); if (next !== zoomed) { zoomed = next; session.setZoomed(next); } },
  });

  const logical = () => remoteDesktopPageSize(ui.size().width, ui.size().height, ui.rotation());

  const scheduleResize = (width: number, height: number, qualityPreset: RemoteDesktopQuality) => {
    if (width < 200 || height < 200) return;
    // Soft keyboard open/close may shrink root height on Android (adjustResize) without changing orientation.
    if ((untracked(ui.keyboard) || untracked(keyboardFrame).height > 0) && lastResizePageWidth > 0 && Math.abs(width - lastResizePageWidth) < 2) {
      return;
    }
    const scale = Math.max(1, Math.min(4, pixelRatio()));
    const deviceKind = detectRemoteDesktopDeviceKind(platform.os, width, height);
    const recommended = computeRecommendedVirtualViewport(width, height, scale, deviceKind, qualityPreset);
    const key = `${recommended.width}x${recommended.height}@${recommended.scale}:${deviceKind}:${qualityPreset}`;
    if (key === lastSentResizeKey) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      if (!alive()) return;
      lastResizePageWidth = width;
      void session.resize({
        width: recommended.width,
        height: recommended.height,
        scale: recommended.scale,
        deviceKind,
      }).then(ok => {
        if (ok && alive()) lastSentResizeKey = key;
      });
    }, 150);
  };

  const refreshSwarmTargets = () => {
    void listSwarmDesktopTargets().then(res => {
      if (!alive()) return;
      setUi('swarmTargets', res.targets);
    }).catch(() => {});
  };
  const selectSwarmDevice = (target: SwarmDesktopTarget) => {
    cancelInteraction(true);
    lastSentResizeKey = '';
    setUi({ selectedTarget: target, devicePickerOpen: false });
    session.selectTarget({
      hostId: target.hostId,
      swarmTarget: buildSwarmRemoteDesktopOpenPayload(target),
    });
  };
  const streaming = computed(() => ui.state().phase === 'live');
  effect(() => { const active = props.active !== false && lifecycle() === 'active', scope = props.scopeKey; untracked(() => { session.setActive(active, scope); if (active) refreshSwarmTargets(); else cancelInteraction(true); }); });
  effect(() => {
    const currentMode = mode();
    const isLive = streaming();
    untracked(() => {
      if (isLive) void session.setCursorMode(currentMode === 'trackpad' ? 'local' : 'host');
    });
  });
  effect(() => {
    const q = quality();
    const isLive = streaming();
    untracked(() => {
      if (isLive) void session.setQuality(q);
    });
  });
  // Resize virtual display ONLY on real page/orientation/quality changes, never when the soft keyboard toggles.
  effect(() => {
    const page = logical();
    const q = quality();
    const isLive = streaming();
    untracked(() => {
      if (page.width >= 200 && page.height >= 200) {
        const nextLandscape = page.width >= page.height;
        if (lastLogicalLandscape !== undefined && lastLogicalLandscape !== nextLandscape && !pointers.size) {
          gestures.reset();
        }
        lastLogicalLandscape = nextLandscape;
        if (isLive) scheduleResize(page.width, page.height, q);
      }
    });
  });
  cleanup(() => {
    clearTimeout(resizeTimer);
    clearPendingMove();
    clearTimeout(clipboardTimer);
    measurement++;
    cancelInteraction();
    props.onOrientationChange?.(undefined);
    session.dispose();
  });

  const live = () => streaming() && !ui.measurementFailed();
  const inset = () => remoteDesktopSafeArea(safeArea(), ui.rotation());
  // The system keyboard inset is physical-bottom; a rotated page keeps its row at the logical bottom instead.
  const softKeyboard = () => ui.keyboard() && !ui.rotation() && keyboardFrame().height > 0;
  const wide = () => ui.lockedOrientation() ? ui.lockedOrientation() === 'landscape' : logical().width > logical().height + (!ui.rotation() && ui.keyboard() ? keyboardFrame().height : 0);
  const place = () => wide() ? widePlace() : uprightPlace(), vertical = () => remoteDesktopBarVertical(place());
  const barArea = () => { const e = inset(), bottom = ui.keyboard() ? 0 : e.bottom; return { x: e.left, y: e.top, width: Math.max(1, ui.region().width - e.left - e.right), height: Math.max(1, ui.region().height - e.top - bottom) }; };
  const barCenter = () => ui.dragged() ?? remoteDesktopBarCenter(place(), ui.barSize(), barArea(), barMargin);
  const health = () => live() ? '#34C759' : ui.state().code ? '#FF9F0A' : '#8E8E93';
  const errorCode = () => ui.measurementFailed() ? 'geometry_failed' : ui.state().phase === 'connecting' ? undefined : ui.state().code;
  const point = (touch: TouchPoint) => remoteDesktopLocalPoint({ x: touch.pageX, y: touch.pageY }, { ...pageOrigin, ...ui.size() }, ui.rotation());
  const hostIsWindows = () => ui.state().platform === 'windows';
  const modifierButtons = () => hostIsWindows() ? WIN_MODIFIERS : MAC_MODIFIERS;

  const cursorScreenPos = () => {
    if (!live() || mode() !== 'trackpad') return null;
    const region = ui.region();
    return projectDesktopCursor(ui.cursor(), { ...viewport, width: region.width, height: region.height }, ui.transform());
  };

  const modeLabel = () => mode() === 'trackpad' ? t('remoteDesktop.trackpad') : mode() === 'cursor' ? t('remoteDesktop.cursor') : t('remoteDesktop.drag');
  const modeIcon = () => mode() === 'trackpad' ? 'cursor' : mode() === 'cursor' ? 'target' : 'hand';
  const cycleMode = () => {
    cancelInteraction();
    const idx = MODE_CYCLE.indexOf(mode());
    setMode(MODE_CYCLE[(idx + 1) % MODE_CYCLE.length]);
  };
  const cycleCursorSize = () => {
    const idx = CURSOR_SIZE_CYCLE.indexOf(cursorSize());
    setCursorSize(CURSOR_SIZE_CYCLE[(idx + 1) % CURSOR_SIZE_CYCLE.length]);
  };
  const cycleQuality = () => {
    const idx = QUALITY_CYCLE.indexOf(quality());
    const next = QUALITY_CYCLE[(idx + 1) % QUALITY_CYCLE.length];
    setQuality(next);
  };
  const qualityLabel = () => {
    const q = quality();
    return q === 'high' ? t('remoteDesktop.quality.high') : q === 'saver' ? t('remoteDesktop.quality.saver') : t('remoteDesktop.quality.auto');
  };
  const qualityIcon = () => quality() === 'high' ? 'sparkling-fill' : quality() === 'saver' ? 'leaf' : 'equalizer-2';

  const sendCombo = (code: string, modifiers: number) => {
    void session.send({ type: 'keyEvent', action: 'down', code, modifiers });
    void session.send({ type: 'keyEvent', action: 'up', code, modifiers });
  };
  const triggerCopy = () => {
    sendCombo('KeyC', hostIsWindows() ? MOD_CTRL : MOD_META);
    clearTimeout(clipboardTimer);
    clipboardTimer = setTimeout(() => {
      clipboardTimer = undefined;
      if (alive()) void session.syncClipboard('get');
    }, 120);
  };
  const triggerPaste = () => {
    const mod = hostIsWindows() ? MOD_CTRL : MOD_META;
    void Clipboard.readText()
      .then(text => (text ? session.syncClipboard('set', text) : false))
      .catch(() => false)
      .finally(() => {
        if (alive()) sendCombo('KeyV', mod);
      });
  };
  const pressAccessoryKey = (key: string) => {
    const mods = ui.modifiers();
    if (mods > 0 && REMOTE_DESKTOP_W3C_KEY_CODES.has(key)) {
      sendCombo(key, mods);
      setUi('modifiers', 0);
      return;
    }
    void session.send({ type: 'key', key });
  };

  function measurePage() {
    const rev = ++measurement; setUi('measurementFailed', false);
    void root?.measure().then(v => { if (!alive() || rev !== measurement) return; if (!v) { measured = false; setUi('measurementFailed', true); return; } pageOrigin = v.pagePosition; measured = true; }).catch(() => { if (alive() && rev === measurement) { measured = false; setUi('measurementFailed', true); } });
  }
  const touchStart = (e: GestureResponderEvent) => { if (live() && measured) for (const pt of e.changedTouches) { pointers.add(pt.identifier); gestures.down(pt.identifier, point(pt)); } };
  // NSH coalesces move events per engine turn. Update both fingers before one pinch calculation.
  const touchMove = (e: GestureResponderEvent) => { if (live() && measured) gestures.moveMany(new Map(e.touches.filter(pt => pointers.has(pt.identifier)).map(pt => [pt.identifier, point(pt)]))); };
  const touchEnd = (e: GestureResponderEvent, cancelled = false) => { for (const pt of e.changedTouches) { gestures.up(pt.identifier, point(pt), cancelled); pointers.delete(pt.identifier); } };
  function rotate() {
    const next = nativeOrientation ? nextRemoteDesktopOrientation(ui.lockedOrientation(), ui.size(), ui.keyboard() ? keyboardFrame().height : 0) : undefined;
    pointers.clear(); gestures.reset(); setUi({ keyboard: false, modifiers: 0, dragged: null }); barDrag = undefined;
    if (next) { setUi('lockedOrientation', next); props.onOrientationChange?.(next); return; }
    setUi('rotation', ui.rotation() ? 0 : initialPortrait === false ? -90 : 90);
  }
  const barHandlers = {
    onMoveShouldSetResponderCapture: (_: unknown, g: { dx: number; dy: number }) => Math.hypot(g.dx, g.dy) > 12,
    onResponderGrant(e: GestureResponderEvent) { if (!measured) return false; const touch = point(e), now = performance.now(); barDrag = { start: barCenter(), touch, last: touch, previous: touch, at: now, previousAt: now }; return true; },
    onResponderMove(e: GestureResponderEvent) {
      if (!barDrag) return;
      const touch = point(e), now = performance.now();
      barDrag = { ...barDrag, previous: barDrag.last, previousAt: barDrag.at, last: touch, at: now };
      setUi('dragged', { x: barDrag.start.x + touch.x - barDrag.touch.x, y: barDrag.start.y + touch.y - barDrag.touch.y });
    },
    onResponderRelease() {
      const cur = barDrag, at = ui.dragged(); barDrag = undefined;
      if (cur && at) {
        // A flick carries the bar on the way it was going before it settles on the nearest edge.
        const carry = 150 / Math.max(1, cur.at - cur.previousAt);
        const next = remoteDesktopBarNearest({ x: at.x + (cur.last.x - cur.previous.x) * carry, y: at.y + (cur.last.y - cur.previous.y) * carry }, barArea());
        if (wide()) setWidePlace(next); else setUprightPlace(next);
      }
      setUi('dragged', null);
    },
    onResponderTerminate: () => { barDrag = undefined; setUi('dragged', null); }, onResponderTerminationRequest: () => false,
  };
  const onSlotResult = (slot: RemoteDesktopFrameSlot, ok: boolean) => { const frame = ok ? frameBuffer.loaded(slot) : frameBuffer.failed(slot); if (!frame) return; setUi(framePatch()); if (ok) void session.decoded(frame); else session.decodeFailed(frame); };

  return <View testID="remote-desktop-page" class="flex-1 overflow-hidden" style={{ backgroundColor: '#000000' }} ref={v => { root = v; }}
    onLayout={e => { const { width, height } = e.bounds.size; if (width > 0 && height > 0) { setUi('size', { width, height }); initialPortrait ??= height >= width; measurePage(); } }}>
    <View class="absolute top-0 left-0 overflow-hidden" style={{ backgroundColor: '#000000', width: logical().width, height: logical().height, transformOrigin: 'top left', transform: ui.rotation() === 90 ? [{ translateX: ui.size().width }, { rotate: '90deg' }] : ui.rotation() === -90 ? [{ translateY: ui.size().height }, { rotate: '-90deg' }] : [] }}>
      <View class="flex-1" style={{ paddingBottom: softKeyboard() ? `calc(env(keyboard-inset-height) + ${accessoryHeight}px)` : ui.keyboard() ? accessoryHeight + inset().bottom : 0 }}>
        <View testID="remote-desktop-region" class="flex-1 overflow-hidden" onLayout={e => {
          const { width, height } = e.bounds.size; if (width <= 0 || height <= 0) return;
          const changed = Math.abs(width - viewport.width) >= 1 || Math.abs(height - viewport.height) >= 1;
          viewport = { ...viewport, width, height }; setUi('region', { width, height });
          if (changed && !pointers.size) gestures.refit();
        }}>
          <View testID="remote-desktop-screen" class="absolute inset-0 overflow-hidden" accessibilityLabel={t('remoteDesktop.screen')} accessibilityHint={t('remoteDesktop.hint')} style={{ pointerEvents: 'box-only' }}
            onStartShouldSetResponder={() => live()} onResponderGrant={() => true} onResponderTerminationRequest={() => false}
            onTouchStart={touchStart} onTouchMove={touchMove} onTouchEnd={e => touchEnd(e)} onTouchCancel={e => touchEnd(e, true)} onResponderTerminate={() => cancelInteraction()}>
            <View style={{ pointerEvents: 'none', position: 'absolute', width: ui.region().width, height: ui.region().height, transformOrigin: 'top left', transitionProperty: 'transform', transitionDuration: ui.settling() && !reduceMotion() ? 180 : 0, transitionTimingFunction: 'ease-out', transform: [{ translateX: ui.transform().x }, { translateY: ui.transform().y }, { scale: ui.transform().scale }] }}>
              <If when={Boolean(ui.owner())}>
                <RemoteDesktopSurface
                  testID="remote-desktop-surface"
                  owner={ui.owner() ?? ''}
                  active={props.active !== false && lifecycle() === 'active' && Boolean(ui.owner()) && (ui.state().phase === 'connecting' || ui.state().phase === 'live')}
                  style={{ position: 'absolute', left: 0, top: 0, width: ui.region().width, height: ui.region().height, opacity: ui.videoActive() ? 1 : 0 }}
                  onSize={e => updateRemoteSize(e.width, e.height)}
                  onFirstFrame={e => {
                    updateRemoteSize(e.width, e.height);
                    setUi('videoActive', true);
                  }}
                />
              </If>
              {([0, 1] as const).map(slot => <Image testID={ui.activeSlot() === slot ? 'remote-desktop-frame' : undefined} src={slot === 0 ? ui.slot0() : ui.slot1()} fadeDuration={0} accessible={ui.activeSlot() === slot} accessibilityLabel={ui.activeSlot() === slot ? t('remoteDesktop.screen') : undefined} style={{ position: 'absolute', left: 0, top: 0, width: ui.region().width, height: ui.region().height, objectFit: 'contain', opacity: !ui.videoActive() && ui.visibleSlot() === slot ? 1 : 0 }} onLoad={() => onSlotResult(slot, true)} onError={() => onSlotResult(slot, false)} />)}
            </View>
          </View>
          <If when={cursorScreenPos() !== null}>
            {() => {
              const pos = () => cursorScreenPos() ?? { x: 0, y: 0 };
              const px = () => CURSOR_SIZES[cursorSize()];
              const pressed = () => ui.cursor().pressed;
              return (
                <View
                  testID="remote-desktop-local-cursor"
                  accessible={false}
                  style={{
                    pointerEvents: 'none',
                    position: 'absolute',
                    left: 0,
                    top: 0,
                    width: px(),
                    height: px(),
                    transformOrigin: 'top left',
                    transform: [
                      { translateX: pos().x - (4.2 / 32) * px() },
                      { translateY: pos().y - (3.2 / 32) * px() },
                      { scale: pressed() ? 0.86 : 1 },
                    ],
                  }}
                >
                  <Image
                    src={localCursorSource(px(), pressed())}
                    fadeDuration={0}
                    accessible={false}
                    style={{ width: px(), height: px() }}
                  />
                </View>
              );
            }}
          </If>
          <If when={!live()}><View testID="remote-desktop-status" class="absolute inset-0 p-6 gap-3 items-center justify-center" style={{ backgroundColor: '#000000', pointerEvents: 'box-none' }}>
            <If when={errorCode()} else={<View role="progressbar" accessibilityLabel={t('remoteDesktop.connecting')} class={props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" size={22} color={white} /></View>}>
              <Text class="text-base font-semibold text-center" style={{ color: white, maxWidth: 420 }}>{t(remoteDesktopMessageKey(errorCode()))}</Text>
              <If when={ui.measurementFailed() || !['unsupported', 'runtime_changed'].includes(ui.state().code ?? '')}>
                <Button testID="remote-desktop-retry" class="rounded-full items-center justify-center px-5" style={{ minHeight: 40, marginTop: 4, backgroundColor: white }} onPress={() => { measurePage(); if (ui.state().phase !== 'live') session.retry(); }}><Text class="font-semibold" style={{ color: '#000000' }}>{t('remoteDesktop.retry')}</Text></Button>
              </If>
            </If>
            <If when={ui.swarmTargets().length > 0}>
              <View testID="remote-desktop-status-devices" class="items-center gap-2" style={{ marginTop: 10, maxWidth: 360 }}>
                <Each of={ui.swarmTargets()} key={item => item.hostId}>
                  {target => {
                    const selected = () => ui.selectedTarget()?.hostId === target().hostId;
                    return (
                      <Button
                        testID={`remote-desktop-swarm-device-${target().deviceId}`}
                        class="flex-row items-center rounded-full px-4"
                        style={{
                          minHeight: 38,
                          gap: 8,
                          backgroundColor: selected() ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.12)',
                          borderWidth: 0.5,
                          borderColor: selected() ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.18)',
                        }}
                        accessibilityLabel={target().name}
                        onPress={() => selectSwarmDevice(target())}
                      >
                        <Icon name="computer" size={16} color={white} />
                        <Text class="text-sm font-medium" style={{ color: white }}>{target().name}</Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </If>
          </View></If>
          <If when={ui.devicePickerOpen() && ui.swarmTargets().length > 0}>
            <View testID="remote-desktop-device-picker" class="absolute inset-0 items-center justify-center p-6" style={{ backgroundColor: 'rgba(0,0,0,0.56)' }}>
              <View class="rounded-2xl p-3 gap-2" style={{ minWidth: 240, maxWidth: 340, backgroundColor: '#1C1C1E', borderWidth: 0.5, borderColor: 'rgba(255,255,255,0.18)' }}>
                <View class="flex-row items-center justify-between px-2 py-1">
                  <Text class="text-sm font-semibold" style={{ color: white }}>{t('remoteDesktop.title')}</Text>
                  <Button testID="remote-desktop-device-picker-close" class="rounded-full items-center justify-center" style={{ width: 28, height: 28 }} accessibilityLabel={t('remoteDesktop.close')} onPress={() => setUi('devicePickerOpen', false)}>
                    <Icon name="close" size={16} color={white} />
                  </Button>
                </View>
                <Each of={ui.swarmTargets()} key={item => item.hostId}>
                  {target => {
                    const selected = () => ui.selectedTarget()?.hostId === target().hostId;
                    return (
                      <Button
                        testID={`remote-desktop-picker-device-${target().deviceId}`}
                        class="flex-row items-center justify-between rounded-xl px-3"
                        style={{ minHeight: 40, gap: 10, backgroundColor: selected() ? 'rgba(255,255,255,0.18)' : 'rgba(255,255,255,0.06)' }}
                        accessibilityLabel={target().name}
                        onPress={() => selectSwarmDevice(target())}
                      >
                        <View class="flex-row items-center" style={{ gap: 8, flex: 1 }}>
                          <Icon name="computer" size={16} color={white} />
                          <Text class="text-sm font-medium" style={{ color: white }}>{target().name}</Text>
                        </View>
                        <If when={selected()}>
                          <Icon name="check" size={15} color={white} />
                        </If>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </View>
          </If>
          <View testID={live() ? 'remote-desktop-controls-live' : 'remote-desktop-controls-pending'} class="absolute"
            style={{ left: 0, top: 0, transform: [{ translateX: barCenter().x - ui.barSize().width / 2 }, { translateY: barCenter().y - ui.barSize().height / 2 }], transitionProperty: 'transform', transitionDuration: ui.dragged() || reduceMotion() ? 0 : 350, transitionTimingFunction: 'ease-out' }}
            onLayout={e => { const { width, height } = e.bounds.size; if (width > 0 && height > 0) setUi('barSize', { width, height }); }} {...barHandlers}>
            <If when={!folded()} else={<BarButton testID="remote-desktop-unfold" label={t('remoteDesktop.showControls')} style={{ width: 44, height: 44, ...barSurface() }} onPress={() => setFolded(false)}><View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: health() }} /></BarButton>}>
              <View testID="remote-desktop-bar" class={vertical() ? 'items-center rounded-full' : 'flex-row items-center rounded-full'} style={{ padding: 3, gap: 2, ...barSurface() }}>
                <BarButton testID="remote-desktop-fold" label={t('remoteDesktop.hideControls')} onPress={() => setFolded(true)}><Icon name="collapse-diagonal" size={18} color={white} /></BarButton>
                <View testID="remote-desktop-health" class="items-center justify-center" style={vertical() ? { paddingVertical: 6 } : { paddingHorizontal: 6 }} accessibilityLabel={t(remoteDesktopMessageKey(live() ? undefined : errorCode()))}><View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: health() }} /></View>
                <If when={ui.swarmTargets().length > 0}>
                  <BarButton testID="remote-desktop-devices" selected={ui.devicePickerOpen()} style={{ backgroundColor: ui.devicePickerOpen() ? 'rgba(255,255,255,0.20)' : undefined }} label={t('remoteDesktop.title')} onPress={() => { refreshSwarmTargets(); setUi('devicePickerOpen', !ui.devicePickerOpen()); }}>
                    <Icon name="computer" size={18} color={white} />
                  </BarButton>
                </If>
                <BarButton testID="remote-desktop-mode" disabled={!live()} selected={mode() === 'trackpad'} style={{ backgroundColor: mode() === 'trackpad' ? 'rgba(255,255,255,0.20)' : undefined }} label={modeLabel()} onPress={cycleMode}><Icon name={modeIcon()} size={18} color={white} opacity={live() ? undefined : 0.45} /></BarButton>
                <If when={mode() === 'trackpad' && live()}>
                  <BarButton testID="remote-desktop-cursor-size" label={t('remoteDesktop.cursorSize', { size: cursorSize().toUpperCase() })} onPress={cycleCursorSize}>
                    <Image src={cursorSizeIconSource(cursorSize())} fadeDuration={0} accessible={false} style={{ width: 18, height: 18 }} />
                  </BarButton>
                </If>
                <If when={live()}>
                  <BarButton testID="remote-desktop-quality" label={t('remoteDesktop.quality', { quality: qualityLabel() })} onPress={cycleQuality}>
                    <Icon name={qualityIcon()} size={18} color={white} />
                  </BarButton>
                </If>
                <If when={ui.transform().scale > 1.01}><BarButton testID="remote-desktop-fit" label={t('remoteDesktop.fit')} onPress={() => { pointers.clear(); gestures.reset(); }}><Icon name="scan-2" size={18} color={white} /></BarButton></If>
                <BarButton testID="remote-desktop-keyboard" selected={ui.keyboard()} disabled={!live()} style={{ backgroundColor: ui.keyboard() ? 'rgba(255,255,255,0.24)' : undefined }} label={t('remoteDesktop.text')} onPress={() => setUi('keyboard', !ui.keyboard())}><Icon name="keyboard" size={18} color={white} opacity={live() ? undefined : 0.45} /></BarButton>
                <BarButton testID="remote-desktop-rotate" label={t('remoteDesktop.rotate')} onPress={rotate}><View style={{ pointerEvents: 'none', transform: [{ rotate: '45deg' }] }}><Icon name="smartphone" size={18} color={white} /></View></BarButton>
                <BarButton testID="remote-desktop-back" label={t('remoteDesktop.close')} onPress={() => { cancelInteraction(true); props.onOrientationChange?.(undefined); session.dispose(); props.onClose(); }}><Icon name="close" size={18} color={white} /></BarButton>
              </View>
            </If>
          </View>
        </View>
      </View>
      <If when={ui.keyboard()}>
        <View testID="remote-desktop-keyboard-footer" class="absolute left-0 right-0 bottom-0" style={{ paddingBottom: softKeyboard() ? 'env(keyboard-inset-height)' : inset().bottom, paddingLeft: inset().left, paddingRight: inset().right }}>
          <Scroll horizontal keyboardShouldPersistTaps="always" style={{ height: accessoryHeight }} contentClass="flex-row items-center" contentStyle={{ gap: 6, paddingHorizontal: 8 }}>
            <Each of={modifierButtons()} key={item => item.id}>
              {entry => {
                const active = () => (ui.modifiers() & entry().bit) !== 0;
                return (
                  <Button
                    testID={`remote-desktop-mod-${entry().id}`}
                    class="rounded-lg items-center justify-center"
                    style={{
                      minWidth: 38,
                      height: 36,
                      paddingHorizontal: 9,
                      backgroundColor: active() ? white : '#2C2C2E',
                    }}
                    disabled={!live()}
                    selected={active()}
                    accessibilityLabel={t('remoteDesktop.pressKey', { key: entry().label })}
                    onPress={() => setUi('modifiers', prev => prev ^ entry().bit)}
                  >
                    <Text style={{ color: active() ? '#000000' : white, fontSize: 14, fontWeight: '600' }}>{entry().label}</Text>
                  </Button>
                );
              }}
            </Each>
            <Button
              testID="remote-desktop-clipboard-copy"
              class="rounded-lg items-center justify-center"
              style={{ minWidth: 44, height: 36, paddingHorizontal: 9, backgroundColor: '#2C2C2E' }}
              disabled={!live()}
              accessibilityLabel={t('remoteDesktop.clipboard.copy')}
              onPress={triggerCopy}
            >
              <Text style={{ color: white, fontSize: 13, fontWeight: '600' }}>{hostIsWindows() ? '^C' : '⌘C'}</Text>
            </Button>
            <Button
              testID="remote-desktop-clipboard-paste"
              class="rounded-lg items-center justify-center"
              style={{ minWidth: 44, height: 36, paddingHorizontal: 9, backgroundColor: '#2C2C2E' }}
              disabled={!live()}
              accessibilityLabel={t('remoteDesktop.clipboard.paste')}
              onPress={triggerPaste}
            >
              <Text style={{ color: white, fontSize: 13, fontWeight: '600' }}>{hostIsWindows() ? '^V' : '⌘V'}</Text>
            </Button>
            <Each of={accessoryKeys}>{entry => <Button testID={`remote-desktop-key-${entry().key}`} class="rounded-lg items-center justify-center" style={{ minWidth: 40, height: 36, paddingHorizontal: 11, backgroundColor: '#2C2C2E' }} disabled={!live()} accessibilityLabel={t('remoteDesktop.pressKey', { key: entry().key })} onPress={() => pressAccessoryKey(entry().key)}><Text style={{ color: white, fontSize: 17 }}>{entry().label}</Text></Button>}</Each>
            <Button testID="remote-desktop-key-hide" class="items-center justify-center" style={{ width: 44, height: 36 }} accessibilityLabel={t('remoteDesktop.hideKeyboard')} onPress={() => setUi({ keyboard: false, modifiers: 0 })}><Icon name="keyboard" size={20} color={white} /></Button>
          </Scroll>
        </View>
      </If>
      <If when={ui.keyboard() && live()}><RemoteDesktopKeyboard send={value => { void session.send(value); }} activeModifiers={() => ui.modifiers()} onConsumeModifiers={() => setUi('modifiers', 0)} onBlur={() => setUi({ keyboard: false, modifiers: 0 })} /></If>
    </View>
  </View>;
}
