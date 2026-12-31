import {
  cleanup,
  effect,
  host,
  Image,
  lifecycle,
  pixelRatio,
  platform,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
  type AuxClickEvent,
  type ContextMenuEvent,
  type KeyEvent,
  type Modifiers,
  type MouseEvent,
  type GestureResponderEvent,
  type ViewRef,
  type ViewStyle,
  type WheelEvent,
} from 'nsh';
import { Button, Tooltip } from 'nsh/base';
import { currentWindow, isAvailable as isDesktopAvailable, Window } from 'nsh/desktop';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createStorageSignal, createStore } from './kit';
import { native } from './runtime';
import {
  desktopPoint,
  INITIAL_DESKTOP_TRANSFORM,
  type DesktopViewport,
} from '../ui/src/lib/remote-desktop/gestures';
import {
  computeDesktopImeBox,
  createDesktopKeyTracker,
  createRemoteDesktopFrameBuffer,
  createRemoteDesktopSession,
  REMOTE_DESKTOP_W3C_KEY_CODES,
  remoteDesktopMessageKey,
  type DesktopImeAnchor,
  type RemoteDesktopFrameSlot,
  type RemoteDesktopState,
} from './remote-desktop-core';
import {
  computeRecommendedVirtualViewport,
  RemoteDesktopSurface,
  type RemoteDesktopQuality,
} from './remote-desktop-surface';
import { DESKTOP_BTN_TRANSITION } from './desktop-motion';
import {
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import {
  buildSwarmRemoteDesktopOpenPayload,
  listSwarmDesktopTargets,
  type SwarmDesktopOpenTarget,
  type SwarmDesktopTarget,
} from './swarm-desktop';

export type DesktopRemoteDesktopTarget = {
  hostId: string;
  label?: string;
  swarmTarget?: SwarmDesktopOpenTarget;
};

type DesktopRemoteDesktopEntry = {
  windowId: string;
  hostId: string;
  label: string;
  swarmTarget?: SwarmDesktopOpenTarget;
};

const openWindows = signal<readonly DesktopRemoteDesktopEntry[]>([]);

const QUALITY_OPTIONS: readonly RemoteDesktopQuality[] = ['auto', 'high', 'saver'];

const MOD_SHIFT = 1;
const MOD_CTRL = 2;
const MOD_ALT = 4;
const MOD_META = 8;

const FALLBACK_KEY_TO_CODE: Record<string, string> = {
  Enter: 'Enter',
  Escape: 'Escape',
  Backspace: 'Backspace',
  Tab: 'Tab',
  ' ': 'Space',
  Space: 'Space',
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
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Delete: 'Delete',
  Insert: 'Insert',
  CapsLock: 'CapsLock',
  Shift: 'ShiftLeft',
  Control: 'ControlLeft',
  Alt: 'AltLeft',
  Meta: 'MetaLeft',
};

function resolveW3cKeyCode(event: KeyEvent): string | null {
  if (event.code && REMOTE_DESKTOP_W3C_KEY_CODES.has(event.code)) {
    return event.code;
  }
  const key = event.key;
  if (!key) return null;
  if (key.length === 1) {
    const upper = key.toUpperCase();
    if (upper >= 'A' && upper <= 'Z') return `Key${upper}`;
    if (key >= '0' && key <= '9') return `Digit${key}`;
  }
  if (/^F([1-9]|1[0-2])$/.test(key)) return key;
  const mapped = FALLBACK_KEY_TO_CODE[key];
  return mapped && REMOTE_DESKTOP_W3C_KEY_CODES.has(mapped) ? mapped : null;
}

function swapCtrlCmdCode(code: string): string {
  if (code === 'ControlLeft') return 'MetaLeft';
  if (code === 'ControlRight') return 'MetaRight';
  if (code === 'MetaLeft') return 'ControlLeft';
  if (code === 'MetaRight') return 'ControlRight';
  return code;
}

function encodeModifiers(m: Modifiers, swapCtrlCmd: boolean): number {
  let mask = 0;
  if (m.shift) mask |= MOD_SHIFT;
  const ctrl = swapCtrlCmd ? m.platform : m.control;
  const meta = swapCtrlCmd ? m.control : m.platform;
  if (ctrl) mask |= MOD_CTRL;
  if (m.alt) mask |= MOD_ALT;
  if (meta) mask |= MOD_META;
  return mask;
}

function clampScrollDelta(value: number): number {
  return Math.max(-1000, Math.min(1000, Math.round(value)));
}

export function openDesktopRemoteDesktopWindow(target: DesktopRemoteDesktopTarget): void {
  if (!isDesktopAvailable) return;
  const hostId = target.hostId.trim();
  if (!hostId || hostId === 'local') return;
  const windowId = `yuri-remote-desktop:${hostId}`;
  const label = target.label?.trim() || hostId;
  const existing = untracked(openWindows).find(item => item.windowId === windowId);
  if (existing) {
    if (existing.label !== label || existing.swarmTarget !== target.swarmTarget) {
      openWindows.set(
        untracked(openWindows).map(item =>
          item.windowId === windowId ? { ...item, label, swarmTarget: target.swarmTarget ?? item.swarmTarget } : item,
        ),
      );
    }
    Window.get(windowId)?.show();
    Window.get(windowId)?.focus();
    return;
  }
  openWindows.set([
    ...untracked(openWindows),
    { windowId, hostId, label, ...(target.swarmTarget ? { swarmTarget: target.swarmTarget } : {}) },
  ]);
}

export function openSwarmRemoteDesktopWindow(target: SwarmDesktopTarget): void {
  openDesktopRemoteDesktopWindow({
    hostId: target.hostId,
    label: target.name,
    swarmTarget: buildSwarmRemoteDesktopOpenPayload(target),
  });
}

export function closeDesktopRemoteDesktopWindow(hostId: string): void {
  const windowId = `yuri-remote-desktop:${hostId.trim()}`;
  openWindows.set(untracked(openWindows).filter(item => item.windowId !== windowId));
}

export function DesktopRemoteDesktopWindowBody(props: {
  entry: DesktopRemoteDesktopEntry;
  focused: () => boolean;
}) {
  const isMac = platform.os === 'macos';
  const alive = createActive(undefined, false);
  const frameBuffer = createRemoteDesktopFrameBuffer();
  const keyTracker = createDesktopKeyTracker();
  const winRef = isDesktopAvailable ? currentWindow() : null;
  const [folded, setFolded] = createStorageSignal<boolean>('desktop-remote-desktop.bar.folded', true, {
    parse: raw => raw !== '0',
    serialize: v => (v ? '1' : '0'),
    debounceMs: 0,
  });

  const [ui, setUi] = createStore({
    state: { phase: 'connecting' } as RemoteDesktopState,
    owner: undefined as string | undefined,
    videoActive: false,
    slot0: undefined as string | undefined,
    slot1: undefined as string | undefined,
    visibleSlot: undefined as RemoteDesktopFrameSlot | undefined,
    activeSlot: undefined as RemoteDesktopFrameSlot | undefined,
    stage: { width: 1280, height: 800 },
    remoteSize: { width: 1920, height: 1080 },
    quality: 'auto' as RemoteDesktopQuality,
    swapModifiersOverride: null as boolean | null,
    clipboardBusy: false,
    preedit: '',
    caretAnchor: undefined as DesktopImeAnchor | undefined,
    clickAnchor: undefined as DesktopImeAnchor | undefined,
    lockedIme: undefined as { caret?: DesktopImeAnchor; click?: DesktopImeAnchor } | undefined,
    swarmTargets: [] as readonly SwarmDesktopTarget[],
    devicePickerOpen: false,
  });

  let imeRef: ViewRef | null = null;
  let primary: { id: number; x: number; y: number } | undefined;
  let viewport: DesktopViewport = { width: 1280, height: 800, remoteWidth: 1920, remoteHeight: 1080 };
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let lastResizeKey = '';

  const framePatch = () => {
    const cur = frameBuffer.state;
    return {
      slot0: cur.slots[0]?.source,
      slot1: cur.slots[1]?.source,
      visibleSlot: cur.visible,
      activeSlot: cur.visible ?? cur.loading,
    };
  };

  const updateRemoteSize = (remoteWidth: number, remoteHeight: number) => {
    if (remoteWidth <= 0 || remoteHeight <= 0) return;
    if (viewport.remoteWidth !== remoteWidth || viewport.remoteHeight !== remoteHeight) {
      viewport = { ...viewport, remoteWidth, remoteHeight };
      setUi('remoteSize', { width: remoteWidth, height: remoteHeight });
    }
  };

  const initialViewport = computeRecommendedVirtualViewport(
    1280,
    800,
    Math.max(1, Math.min(4, winRef?.state()?.scaleFactor ?? pixelRatio())),
    'desktop',
    'auto',
  );

  const session = createRemoteDesktopSession({
    scopeKey: `pc-viewer:${props.entry.hostId}`,
    hostId: props.entry.hostId,
    ...(props.entry.swarmTarget ? { swarmTarget: props.entry.swarmTarget } : {}),
    call: native,
    subscribe: listener => host.on('remoteDesktop.event', listener),
    preferVideo: true,
    deviceKind: 'desktop',
    cursorMode: 'host',
    quality: 'auto',
    viewport: {
      width: initialViewport.width,
      height: initialViewport.height,
      scale: initialViewport.scale,
    },
    onOwnerChange: nextOwner => setUi({ owner: nextOwner, ...(nextOwner ? {} : { videoActive: false }) }),
    changed: value => {
      if (value.frame) {
        updateRemoteSize(value.frame.width, value.frame.height);
      } else if (value.video) {
        updateRemoteSize(value.logicalWidth ?? value.video.width, value.logicalHeight ?? value.video.height);
      } else if (value.width && value.height) {
        updateRemoteSize(value.logicalWidth ?? value.width, value.logicalHeight ?? value.height);
      }
      frameBuffer.push(value.frame);
      const nextCaret = value.caret?.visible && value.caret.x !== undefined && value.caret.y !== undefined
        ? { x: value.caret.x, y: value.caret.y, ...(value.caret.height !== undefined ? { height: value.caret.height } : {}) }
        : value.caret?.visible === false
          ? undefined
          : untracked(ui.caretAnchor);
      setUi({
        ...framePatch(),
        state: value,
        caretAnchor: value.phase === 'live' ? nextCaret : undefined,
        ...(value.phase !== 'live' ? { clickAnchor: undefined, lockedIme: undefined, preedit: '' } : {}),
        ...(value.video ? { videoActive: true } : value.phase !== 'live' ? { videoActive: false } : {}),
      });
    },
  });

  const live = () => ui.state().phase === 'live';
  const errorCode = () => (ui.state().phase === 'connecting' ? undefined : ui.state().code);
  const remotePlatform = () => ui.state().platform;
  const isCrossOs = () => {
    const remoteOs = remotePlatform();
    return Boolean(remoteOs && remoteOs !== platform.os);
  };
  const swapModifiers = () => {
    const override = ui.swapModifiersOverride();
    if (override !== null) return override;
    return isCrossOs();
  };

  const scheduleResize = (width: number, height: number, quality: RemoteDesktopQuality) => {
    if (width < 200 || height < 200) return;
    const scale = Math.max(1, Math.min(4, winRef?.state()?.scaleFactor ?? pixelRatio()));
    const recommended = computeRecommendedVirtualViewport(width, height, scale, 'desktop', quality);
    const key = `${recommended.width}x${recommended.height}@${recommended.scale}:${quality}`;
    if (key === lastResizeKey) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      if (!alive()) return;
      lastResizeKey = key;
      void session.resize({
        width: recommended.width,
        height: recommended.height,
        scale: recommended.scale,
        deviceKind: 'desktop',
      });
    }, 300);
  };

  const refreshSwarmTargets = () => {
    void listSwarmDesktopTargets({ mode: 'gateway' }).then(res => {
      if (!alive()) return;
      setUi('swarmTargets', res.targets);
    }).catch(() => {});
  };

  effect(() => {
    const active = lifecycle() !== 'background';
    untracked(() => {
      session.setActive(active);
      if (active) refreshSwarmTargets();
    });
  });

  effect(() => {
    const isFocused = props.focused();
    const isLive = live();
    untracked(() => {
      if (isFocused && isLive) {
        imeRef?.focus();
      } else {
        primary = undefined;
        keyTracker.reset();
        setUi({ preedit: '', lockedIme: undefined, caretAnchor: undefined, clickAnchor: undefined });
        if (isLive) void session.send({ type: 'release' });
      }
    });
  });

  cleanup(() => {
    clearTimeout(resizeTimer);
    session.dispose();
  });

  const normalizedPoint = (position: { x: number; y: number }) =>
    desktopPoint(position, viewport, INITIAL_DESKTOP_TRANSFORM);

  const handleMouseMove = (e: MouseEvent) => {
    if (primary || e.pressedButton === 'left' || !live()) return;
    const pt = normalizedPoint(e.position);
    if (!pt) return;
    void session.send({
      type: 'pointer',
      action: 'move',
      x: pt.x,
      y: pt.y,
      modifiers: encodeModifiers(e.modifiers, swapModifiers()),
    });
  };

  // NSH cancels a press as soon as a drag starts. The original pointer's
  // touch stream continues through the actual mouse release, even off-stage.
  const handlePrimary = (action: 'down' | 'move' | 'up', e: GestureResponderEvent) => {
    if (action === 'down' ? primary !== undefined : primary?.id !== e.identifier) return;
    if (!live()) return;
    const pt = normalizedPoint({ x: e.locationX, y: e.locationY }) ?? (action === 'up' ? primary : undefined);
    if (!pt) return;
    if (action === 'down') {
      primary = { id: e.identifier, x: pt.x, y: pt.y };
      setUi({ clickAnchor: { x: pt.x, y: pt.y }, caretAnchor: undefined, lockedIme: undefined, preedit: '' });
    }
    else if (action === 'up') primary = undefined;
    else if (primary) {
      primary.x = pt.x;
      primary.y = pt.y;
    }
    void session.send({
      type: 'pointer',
      action,
      x: pt.x,
      y: pt.y,
      button: 0,
      modifiers: encodeModifiers(e.modifiers, swapModifiers()),
    });
  };

  const handleMouseUp = (e: MouseEvent) => {
    if (!live() || !e.button || e.button === 'left') return;
    const pt = normalizedPoint(e.position);
    if (!pt) return;
    const button = e.button === 'middle' ? 1 : e.button === 'right' ? 2 : undefined;
    if (button === undefined) return;
    void session.send({
      type: 'pointer',
      action: 'up',
      x: pt.x,
      y: pt.y,
      button,
      modifiers: encodeModifiers(e.modifiers, swapModifiers()),
    });
  };

  const handleAuxClick = (e: AuxClickEvent) => {
    if (!live() || e.button !== 'middle') return;
    const pt = normalizedPoint(e.position);
    if (!pt) return;
    void session.send({
      type: 'pointer',
      action: 'click',
      x: pt.x,
      y: pt.y,
      button: 1,
      modifiers: encodeModifiers(e.modifiers, swapModifiers()),
    });
  };

  const handleContextMenu = (e: ContextMenuEvent) => {
    imeRef?.focus();
    if (!live()) return;
    const pt = normalizedPoint(e.position);
    if (!pt) return;
    void session.send({
      type: 'pointer',
      action: 'right',
      x: pt.x,
      y: pt.y,
      button: 2,
      modifiers: encodeModifiers(e.modifiers, swapModifiers()),
    });
  };

  const handleWheel = (e: WheelEvent) => {
    if (!live()) return;
    const pt = normalizedPoint(e.position);
    const scale = e.deltaMode === 'lines' ? 24 : 1;
    const dx = clampScrollDelta(e.delta.x * scale);
    const dy = clampScrollDelta(e.delta.y * scale);
    if (dx === 0 && dy === 0) return;
    void session.send({
      type: 'scroll',
      dx,
      dy,
      ...(pt ? { x: pt.x, y: pt.y } : {}),
      modifiers: encodeModifiers(e.modifiers, swapModifiers()),
    });
  };

  const handleKeyTransition = (action: 'down' | 'up', e: KeyEvent) => {
    if (!live() || e.isComposing) return;
    const rawCode = resolveW3cKeyCode(e);
    if (!rawCode) return;
    const swap = swapModifiers();
    const code = swap ? swapCtrlCmdCode(rawCode) : rawCode;
    const modifiers = encodeModifiers(e.modifiers, swap);

    for (const ev of keyTracker.transition(action, code, modifiers, e.repeat)) {
      void session.send(ev);
    }
  };

  const handleTextInput = (e: { text: string }) => {
    if (!live() || !e.text) return;
    if (ui.preedit() || ui.lockedIme()) setUi({ preedit: '', lockedIme: undefined });
    for (const ev of keyTracker.commitText(e.text)) {
      void session.send(ev);
    }
  };

  const handleCompositionChange = (e: { composing: boolean; text: string }) => {
    if (!live() || !e.composing) {
      setUi({ preedit: '', lockedIme: undefined });
      return;
    }
    const locked = untracked(ui.lockedIme) ?? {
      caret: untracked(ui.caretAnchor),
      click: untracked(ui.clickAnchor),
    };
    setUi({ preedit: e.text, lockedIme: locked });
  };

  const imeBox = () => {
    const locked = ui.lockedIme();
    return computeDesktopImeBox({
      stageWidth: ui.stage().width,
      stageHeight: ui.stage().height,
      remoteWidth: ui.remoteSize().width,
      remoteHeight: ui.remoteSize().height,
      caret: locked ? locked.caret : ui.caretAnchor(),
      click: locked ? locked.click : ui.clickAnchor(),
    });
  };

  const handleSyncClipboard = () => {
    if (!live() || ui.clipboardBusy()) return;
    setUi('clipboardBusy', true);
    void session.syncClipboard('sync')
      .finally(() => {
        if (alive()) setUi('clipboardBusy', false);
      });
  };

  const setQuality = (next: RemoteDesktopQuality) => {
    if (ui.quality() === next) return;
    setUi('quality', next);
    void session.setQuality(next);
    const stage = ui.stage();
    scheduleResize(stage.width, stage.height, next);
  };

  const toggleFullscreen = () => {
    if (!winRef) return;
    const mode = winRef.state()?.mode;
    winRef.setMode(mode === 'fullScreen' ? 'normal' : 'fullScreen');
  };

  const onSlotResult = (slot: RemoteDesktopFrameSlot, ok: boolean) => {
    const frame = ok ? frameBuffer.loaded(slot) : frameBuffer.failed(slot);
    if (!frame) return;
    setUi(framePatch());
    if (ok) void session.decoded(frame);
    else session.decodeFailed(frame);
  };

  const transportLabel = () => {
    const tr = ui.state().stats?.transport ?? ui.state().transport;
    if (tr === 'direct') return t('remoteDesktop.transport.direct');
    if (tr === 'tunnel') return t('remoteDesktop.transport.relay');
    return '';
  };

  const codecLabel = () => {
    const codec = ui.state().stats?.codec ?? ui.state().codec ?? ui.state().video?.codec;
    if (!codec) return '';
    return codec === 'h264' ? 'H.264' : codec === 'hevc' ? 'HEVC' : 'JPEG';
  };

  const resolutionLabel = () => {
    const st = ui.state();
    const w = st.logicalWidth ?? st.width ?? st.video?.width ?? st.frame?.width;
    const h = st.logicalHeight ?? st.height ?? st.video?.height ?? st.frame?.height;
    return w && h ? `${w}×${h}` : '';
  };

  const fpsRttLabel = () => {
    const stats = ui.state().stats;
    if (!stats) return '';
    const parts: string[] = [];
    if (stats.fps > 0) parts.push(`${Math.round(stats.fps)} fps`);
    if (stats.rttMs !== undefined) parts.push(`${Math.round(stats.rttMs)} ms`);
    return parts.join(' · ');
  };

  const healthColor = () => (live() ? '#34C759' : errorCode() ? '#FF9F0A' : '#8E8E93');

  const qualityLabel = () => {
    const preset = ui.quality();
    return preset === 'high'
      ? t('remoteDesktop.quality.high')
      : preset === 'saver'
        ? t('remoteDesktop.quality.saver')
        : t('remoteDesktop.quality.auto');
  };

  const qualityShort = () => {
    const preset = ui.quality();
    return preset === 'high' ? 'HD' : preset === 'saver' ? 'SD' : 'A';
  };

  const cycleQuality = () => {
    const idx = QUALITY_OPTIONS.indexOf(ui.quality());
    setQuality(QUALITY_OPTIONS[(idx + 1) % QUALITY_OPTIONS.length]);
  };

  const isFullscreen = () => winRef?.state()?.mode === 'fullScreen';

  const statusTooltipText = () => {
    const parts: string[] = [props.entry.label];
    if (live()) {
      const tr = transportLabel();
      const cd = codecLabel();
      const fr = fpsRttLabel();
      const res = resolutionLabel();
      if (tr) parts.push(tr);
      if (cd) parts.push(cd);
      if (fr) parts.push(fr);
      if (res) parts.push(ui.state().virtualDisplay ? `${t('remoteDesktop.virtualDisplay')} ${res}` : res);
    } else {
      parts.push(t(remoteDesktopMessageKey(errorCode())));
    }
    return parts.join(' · ');
  };

  const sideGlassSurface = (): ViewStyle =>
    isMac
      ? {
          glassEffect: 'regular',
          glassTintColor: 'rgba(18, 18, 22, 0.34)',
          backgroundColor: 'rgba(18, 18, 22, 0.16)',
          borderRadius: 999,
          boxShadow: '0 10px 30px rgba(0, 0, 0, 0.34), 0 1px 4px rgba(0, 0, 0, 0.22)',
        }
      : {
          backgroundColor: 'rgba(20, 20, 24, 0.74)',
          backdropFilter: 'blur(24px) saturate(1.35)',
          borderWidth: 1,
          borderColor: 'rgba(255, 255, 255, 0.14)',
          borderRadius: 999,
          boxShadow: '0 10px 28px rgba(0, 0, 0, 0.42)',
        };

  const renderSideTooltip = (text: string) => (
    <Tooltip
      placement="left"
      offset={10}
      delay={200}
      style={{
        ...desktopGlassPopoverStyle(10),
        paddingHorizontal: 10,
        paddingVertical: 5,
        ...DESKTOP_GLASS_POPOVER_TRANSITION,
      }}
      startingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
      endingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
    >
      <Text style={{ fontSize: 12, lineHeight: 16, color: desktopPalette().foreground }}>{text}</Text>
    </Tooltip>
  );

  const sideButtonStyle = (active = false, disabled = false): ViewStyle => ({
    width: 36,
    height: 36,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: active ? 'rgba(255, 255, 255, 0.22)' : 'transparent',
    opacity: disabled ? 0.42 : 1,
    ...DESKTOP_BTN_TRANSITION,
  });

  return (
    <View
      testID={`desktop-remote-desktop-window-${props.entry.hostId}`}
      style={{ flex: 1, position: 'relative', overflow: 'hidden', backgroundColor: '#000000' }}
    >
      {/* Full-bleed immersive remote screen stage */}
      <View
        testID="desktop-remote-desktop-stage"
        accessibilityLabel={t('remoteDesktop.screen')}
        style={{ flex: 1, position: 'relative', overflow: 'hidden', backgroundColor: '#000000' }}
        onLayout={e => {
          const { width, height } = e.bounds.size;
          if (width <= 0 || height <= 0) return;
          const changed = Math.abs(width - viewport.width) >= 1 || Math.abs(height - viewport.height) >= 1;
          viewport = { ...viewport, width, height };
          setUi('stage', { width, height });
          if (changed) scheduleResize(width, height, untracked(ui.quality));
        }}
        onMouseMove={handleMouseMove}
        onPressDown={() => imeRef?.focus()}
        onTouchStart={e => handlePrimary('down', e)}
        onTouchMove={e => handlePrimary('move', e)}
        onTouchEnd={e => handlePrimary('up', e)}
        onTouchCancel={e => handlePrimary('up', e)}
        onMouseUp={handleMouseUp}
        onAuxClick={handleAuxClick}
        onContextMenu={handleContextMenu}
        onWheel={handleWheel}
      >
        <If when={Boolean(ui.owner())}>
          <RemoteDesktopSurface
            testID="desktop-remote-desktop-surface"
            owner={ui.owner() ?? ''}
            active={lifecycle() !== 'background' && Boolean(ui.owner()) && (ui.state().phase === 'connecting' || ui.state().phase === 'live')}
            style={{
              pointerEvents: 'none',
              position: 'absolute',
              left: 0,
              top: 0,
              width: ui.stage().width,
              height: ui.stage().height,
              opacity: ui.videoActive() ? 1 : 0,
            }}
            onSize={e => updateRemoteSize(e.width, e.height)}
            onFirstFrame={e => {
              updateRemoteSize(e.width, e.height);
              setUi('videoActive', true);
            }}
          />
        </If>
        {([0, 1] as const).map(slot => (
          <Image
            testID={ui.activeSlot() === slot ? 'desktop-remote-desktop-frame' : undefined}
            src={slot === 0 ? ui.slot0() : ui.slot1()}
            fadeDuration={0}
            accessible={false}
            style={{
              pointerEvents: 'none',
              position: 'absolute',
              left: 0,
              top: 0,
              width: ui.stage().width,
              height: ui.stage().height,
              objectFit: 'contain',
              opacity: !ui.videoActive() && ui.visibleSlot() === slot ? 1 : 0,
            }}
            onLoad={() => onSlotResult(slot, true)}
            onError={() => onSlotResult(slot, false)}
          />
        ))}

        {/* Focus + IME anchor positioned at the remote caret (or last click) so OS candidate windows follow the cursor */}
        <View
          testID="desktop-remote-desktop-ime-anchor"
          ref={node => { imeRef = node; }}
          focusable
          captureKeys="all"
          accessibilityLabel={t('remoteDesktop.screen')}
          onKeyDown={e => handleKeyTransition('down', e)}
          onKeyUp={e => handleKeyTransition('up', e)}
          onTextInput={handleTextInput}
          onCompositionChange={handleCompositionChange}
          onBlur={() => {
            keyTracker.reset();
            setUi({ preedit: '', lockedIme: undefined });
            if (live() && !primary) void session.send({ type: 'release' });
          }}
          style={{
            pointerEvents: 'none',
            position: 'absolute',
            left: imeBox().left,
            top: imeBox().top,
            maxWidth: imeBox().maxWidth,
            minWidth: live() && ui.preedit() ? 16 : 2,
            minHeight: live() && ui.preedit() ? Math.ceil(imeBox().fontSize * 1.35) + 6 : 20,
            paddingHorizontal: live() && ui.preedit() ? 8 : 0,
            paddingVertical: live() && ui.preedit() ? 3 : 0,
            borderRadius: 6,
            backgroundColor: live() && ui.preedit() ? 'rgba(24, 24, 28, 0.94)' : 'transparent',
            borderWidth: live() && ui.preedit() ? 1 : 0,
            borderColor: 'rgba(255, 255, 255, 0.16)',
          }}
        >
          <If when={live() && Boolean(ui.preedit())}>
            <Text
              testID="desktop-remote-desktop-preedit"
              class="truncate"
              style={{
                fontSize: imeBox().fontSize,
                lineHeight: Math.ceil(imeBox().fontSize * 1.35),
                fontWeight: '500',
                color: '#FFFFFF',
              }}
            >
              {ui.preedit()}
            </Text>
          </If>
        </View>

        <If when={!live()}>
          <View
            testID="desktop-remote-desktop-status"
            desktop={{ windowDrag: true }}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              padding: 24,
              gap: 12,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: 'rgba(10,10,12,0.92)',
            }}
          >
            <If
              when={Boolean(errorCode())}
              else={() => (
                <View
                  role="progressbar"
                  accessibilityLabel={t('remoteDesktop.connecting')}
                  class={lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}
                >
                  <Icon name="loader-4" size={22} color="#FFFFFF" />
                </View>
              )}
            >
              <Text style={{ fontSize: 14, fontWeight: '600', color: '#FFFFFF', textAlign: 'center', maxWidth: 420 }}>
                {t(remoteDesktopMessageKey(errorCode()))}
              </Text>
              <If when={!['unsupported', 'runtime_changed'].includes(ui.state().code ?? '')}>
                <Button
                  testID="desktop-remote-desktop-retry"
                  desktop={{ windowDrag: false }}
                  style={{
                    minHeight: 34,
                    paddingHorizontal: 16,
                    borderRadius: 999,
                    backgroundColor: '#FFFFFF',
                    alignItems: 'center',
                    justifyContent: 'center',
                    marginTop: 4,
                  }}
                  onPress={() => session.retry()}
                >
                  <Text style={{ fontSize: 12.5, fontWeight: '600', color: '#000000' }}>
                    {t('remoteDesktop.retry')}
                  </Text>
                </Button>
              </If>
            </If>
            <If when={ui.swarmTargets().some(item => item.hostId !== props.entry.hostId)}>
              <View testID="desktop-remote-desktop-status-devices" style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 6, maxWidth: 420 }}>
                <Each of={ui.swarmTargets().filter(item => item.hostId !== props.entry.hostId)} key={item => item.hostId}>
                  {target => (
                    <Button
                      testID={`desktop-remote-desktop-status-device-${target().deviceId}`}
                      desktop={{ windowDrag: false }}
                      style={{
                        minHeight: 32,
                        paddingHorizontal: 12,
                        borderRadius: 999,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 6,
                        backgroundColor: 'rgba(255, 255, 255, 0.12)',
                        borderWidth: 0.5,
                        borderColor: 'rgba(255, 255, 255, 0.18)',
                      }}
                      hoverStyle={{ backgroundColor: 'rgba(255, 255, 255, 0.20)' }}
                      onPress={() => openSwarmRemoteDesktopWindow(target())}
                    >
                      <Icon name="computer" size={13} color="#FFFFFF" />
                      <Text style={{ fontSize: 12, fontWeight: '500', color: '#FFFFFF' }}>{target().name}</Text>
                    </Button>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </If>
      </View>

      <If when={ui.devicePickerOpen() && ui.swarmTargets().length > 0}>
        <View
          testID="desktop-remote-desktop-device-picker"
          style={{
            position: 'absolute',
            top: 0,
            bottom: 0,
            right: 64,
            justifyContent: 'center',
            alignItems: 'flex-end',
            pointerEvents: 'box-none',
          }}
        >
          <View
            style={{
              ...desktopGlassPopoverStyle(12),
              minWidth: 200,
              maxWidth: 280,
              padding: 6,
              gap: 2,
            }}
          >
            <Each of={ui.swarmTargets()} key={item => item.hostId}>
              {target => {
                const isCurrent = () => target().hostId === props.entry.hostId;
                return (
                  <Button
                    testID={`desktop-remote-desktop-picker-device-${target().deviceId}`}
                    style={{
                      minHeight: 32,
                      paddingHorizontal: 10,
                      borderRadius: 8,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      backgroundColor: isCurrent() ? 'rgba(255, 255, 255, 0.12)' : 'transparent',
                    }}
                    hoverStyle={{ backgroundColor: 'rgba(255, 255, 255, 0.16)' }}
                    onPress={() => {
                      setUi('devicePickerOpen', false);
                      if (!isCurrent()) openSwarmRemoteDesktopWindow(target());
                    }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1, minWidth: 0 }}>
                      <Icon name="computer" size={14} color={desktopPalette().foreground} />
                      <Text class="truncate" style={{ fontSize: 12.5, fontWeight: '500', color: desktopPalette().foreground }}>
                        {target().name}
                      </Text>
                    </View>
                    <If when={isCurrent()}>
                      <Icon name="check" size={13} color={desktopPalette().primary} />
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>
      </If>

      {/* Side-docked Liquid Glass floating controls (mirrors mobile collapsible capsule; zero OS studio bar) */}
      <View
        testID={live() ? 'desktop-remote-desktop-controls-live' : 'desktop-remote-desktop-controls-pending'}
        style={{
          position: 'absolute',
          top: 0,
          bottom: 0,
          right: 12,
          justifyContent: 'center',
          alignItems: 'flex-end',
          pointerEvents: 'box-none',
        }}
      >
        <If
          when={!folded()}
          else={() => (
            <View
              testID="desktop-remote-desktop-collapsed"
              style={{
                width: 36,
                paddingVertical: 5,
                paddingHorizontal: 3,
                gap: 4,
                alignItems: 'center',
                ...sideGlassSurface(),
              }}
            >
              {/* Drag grip for moving the immersive borderless window while collapsed */}
              <View
                testID="desktop-remote-desktop-drag-handle"
                desktop={{ windowDrag: true }}
                style={{
                  width: 28,
                  height: 16,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <View
                  style={{
                    width: 14,
                    height: 3,
                    borderRadius: 1.5,
                    backgroundColor: 'rgba(255, 255, 255, 0.36)',
                  }}
                />
              </View>
              <Button
                testID="desktop-remote-desktop-unfold"
                accessibilityLabel={t('remoteDesktop.showControls')}
                tooltip={renderSideTooltip(statusTooltipText())}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 999,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: 'transparent',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: 'rgba(255, 255, 255, 0.14)' }}
                onPress={() => setFolded(false)}
              >
                <View
                  style={{
                    width: 9,
                    height: 9,
                    borderRadius: 4.5,
                    backgroundColor: healthColor(),
                  }}
                />
              </Button>
            </View>
          )}
        >
          <View
            testID="desktop-remote-desktop-bar"
            style={{
              width: 44,
              padding: 4,
              gap: 2,
              alignItems: 'center',
              ...sideGlassSurface(),
            }}
          >
            {/* Window drag grip */}
            <View
              testID="desktop-remote-desktop-drag-handle"
              desktop={{ windowDrag: true }}
              style={{
                width: 36,
                height: 18,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <View
                style={{
                  width: 16,
                  height: 3,
                  borderRadius: 1.5,
                  backgroundColor: 'rgba(255, 255, 255, 0.36)',
                }}
              />
            </View>

            {/* Fold back to side edge */}
            <Button
              testID="desktop-remote-desktop-fold"
              accessibilityLabel={t('remoteDesktop.hideControls')}
              tooltip={renderSideTooltip(t('remoteDesktop.hideControls'))}
              style={sideButtonStyle()}
              hoverStyle={{ backgroundColor: 'rgba(255, 255, 255, 0.14)' }}
              onPress={() => setFolded(true)}
            >
              <Icon name="collapse-diagonal" size={16} color="#FFFFFF" />
            </Button>

            {/* Connection & telemetry indicator */}
            <View
              testID="desktop-remote-desktop-health"
              accessibilityLabel={statusTooltipText()}
              tooltip={renderSideTooltip(statusTooltipText())}
              style={{
                width: 36,
                height: 20,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 3.5,
                  backgroundColor: healthColor(),
                }}
              />
            </View>

            {/* Authorized same-account Swarm desktop devices */}
            <If when={ui.swarmTargets().length > 0}>
              <Button
                testID="desktop-remote-desktop-devices"
                accessibilityLabel={t('remoteDesktop.title')}
                tooltip={renderSideTooltip(t('remoteDesktop.title'))}
                selected={ui.devicePickerOpen()}
                style={sideButtonStyle(ui.devicePickerOpen())}
                hoverStyle={{ backgroundColor: 'rgba(255, 255, 255, 0.16)' }}
                onPress={() => {
                  refreshSwarmTargets();
                  setUi('devicePickerOpen', !ui.devicePickerOpen());
                }}
              >
                <Icon name="computer" size={16} color="#FFFFFF" />
              </Button>
            </If>

            {/* Quality cycle (A / HD / SD) */}
            <If when={live()}>
              <Button
                testID="desktop-remote-desktop-quality"
                accessibilityLabel={t('remoteDesktop.quality', { quality: qualityLabel() })}
                tooltip={renderSideTooltip(t('remoteDesktop.quality', { quality: qualityLabel() }))}
                style={sideButtonStyle(ui.quality() === 'high')}
                hoverStyle={{ backgroundColor: 'rgba(255, 255, 255, 0.16)' }}
                onPress={cycleQuality}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700' }}>
                  {qualityShort()}
                </Text>
              </Button>
            </If>

            {/* Cross-OS Ctrl <-> Cmd modifier swap */}
            <If when={isCrossOs()}>
              <Button
                testID="desktop-remote-desktop-swap-modifiers"
                accessibilityLabel={t('remoteDesktop.swapModifiers')}
                tooltip={renderSideTooltip(t('remoteDesktop.swapModifiers'))}
                selected={swapModifiers()}
                style={sideButtonStyle(swapModifiers())}
                hoverStyle={{ backgroundColor: 'rgba(255, 255, 255, 0.16)' }}
                onPress={() => setUi('swapModifiersOverride', !swapModifiers())}
              >
                <Icon name="arrow-left-right" size={16} color="#FFFFFF" />
              </Button>
            </If>

            {/* Clipboard sync */}
            <Button
              testID="desktop-remote-desktop-clipboard"
              accessibilityLabel={t('remoteDesktop.clipboard.sync')}
              tooltip={renderSideTooltip(t('remoteDesktop.clipboard.sync'))}
              disabled={!live() || ui.clipboardBusy()}
              style={sideButtonStyle(false, !live() || ui.clipboardBusy())}
              hoverStyle={live() ? { backgroundColor: 'rgba(255, 255, 255, 0.16)' } : undefined}
              onPress={handleSyncClipboard}
            >
              <Icon name="clipboard" size={16} color="#FFFFFF" />
            </Button>

            {/* Fullscreen toggle */}
            <Button
              testID="desktop-remote-desktop-fullscreen"
              accessibilityLabel={t('remoteDesktop.fullscreen')}
              tooltip={renderSideTooltip(t('remoteDesktop.fullscreen'))}
              style={sideButtonStyle(isFullscreen())}
              hoverStyle={{ backgroundColor: 'rgba(255, 255, 255, 0.16)' }}
              onPress={toggleFullscreen}
            >
              <Icon name={isFullscreen() ? 'fullscreen-exit' : 'fullscreen'} size={16} color="#FFFFFF" />
            </Button>

            <View
              style={{
                width: 20,
                height: 0.5,
                marginVertical: 2,
                backgroundColor: 'rgba(255, 255, 255, 0.16)',
              }}
            />

            {/* Minimize window */}
            <Button
              testID="desktop-remote-desktop-minimize"
              accessibilityLabel={t('header.windowControls.minimize')}
              tooltip={renderSideTooltip(t('header.windowControls.minimize'))}
              style={sideButtonStyle()}
              hoverStyle={{ backgroundColor: 'rgba(255, 255, 255, 0.14)' }}
              onPress={() => winRef?.minimize()}
            >
              <Icon name="subtract" size={16} color="#FFFFFF" />
            </Button>

            {/* Close window */}
            <Button
              testID="desktop-remote-desktop-close"
              accessibilityLabel={t('remoteDesktop.close')}
              tooltip={renderSideTooltip(t('remoteDesktop.close'))}
              style={sideButtonStyle()}
              hoverStyle={{ backgroundColor: 'rgba(255, 69, 58, 0.34)' }}
              onPress={() => closeDesktopRemoteDesktopWindow(props.entry.hostId)}
            >
              <Icon name="close" size={16} color="#FFFFFF" />
            </Button>
          </View>
        </If>
      </View>
    </View>
  );
}

/** Mounted once at the top level of `YuriDesktopApp` to host standalone PC-to-PC remote desktop windows. */
export function DesktopRemoteDesktopWindows() {
  return (
    <If when={isDesktopAvailable}>
      <Each of={openWindows()} key={item => item.windowId}>
        {entry => {
          const item = untracked(entry);
          const focused = signal(true);
          return (
            <Window
              id={item.windowId}
              open
              title={`${t('remoteDesktop.title')} — ${entry().label}`}
              defaultSize={{ width: 1280, height: 800 }}
              minSize={{ width: 640, height: 420 }}
              defaultPosition="center"
              titleBar={{
                style: 'hidden',
                controls: 'app',
              }}
              onFocusChange={e => focused.set(Boolean(e.focused))}
              onOpenChange={e => {
                if (!e.open) closeDesktopRemoteDesktopWindow(item.hostId);
              }}
            >
              <DesktopRemoteDesktopWindowBody entry={entry()} focused={focused} />
            </Window>
          );
        }}
      </Each>
    </If>
  );
}
