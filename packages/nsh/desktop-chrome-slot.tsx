import {
  computed,
  createMotion,
  effect,
  Image,
  lifecycle,
  platform,
  reduceMotion,
  Shader,
  shadersAvailable,
  signal,
  token,
  untracked,
  View,
  windowSize,
  type ViewStyle,
} from 'nsh';
import type {
  GuiChromeColorVariant,
  GuiChromeDimension,
  GuiChromeGradientVariant,
  GuiChromeHeaderScrimMode,
  GuiChromeLayer,
  GuiChromeLayerAction,
  GuiChromeMotionSpec,
  GuiChromeShaderSpec,
  GuiChromeSlotId,
  GuiChromeSlotSpec,
  GuiChromeStateStyle,
} from '../ui/src/lib/gui-plugins/chrome-decorations';
import type { Theme } from '../ui/src/types/theme';
import { nativeAppearance } from './appearance';
import { colorScheme } from './appearance-colors';
import { activeChromeHeaderScrim, activeChromeSlot } from './chrome-decorations-catalog';
import { desktopPalette } from './desktop-theme';

const DEFAULT_TILE_SIZE = 256;
const MAX_TILES_PER_AXIS = 12;

function memo<T>(read: () => T): () => T {
  return typeof computed === 'function' ? computed(read) : read;
}

function readUntracked<T>(read: () => T): T {
  return typeof untracked === 'function' ? untracked(read) : read();
}

function activeChromeDark(): boolean {
  const desktopScheme = nativeAppearance.desktop?.()?.scheme();
  if (desktopScheme) return desktopScheme === 'dark';
  return colorScheme() === 'dark';
}

function activeWindowChromeScope(): {
  hostID: string | undefined;
  themeId: string | undefined;
  activeTheme: Theme | undefined;
} {
  const appearance = nativeAppearance.current();
  const dark = activeChromeDark();
  const variant = dark ? 'dark' : 'light';
  const activeTheme = appearance?.webTheme?.[variant];
  const themeId = activeTheme?.metadata?.id ?? appearance?.themeIDs?.[variant];
  const hostID = appearance?.sourceHost?.hostID;
  return { hostID, themeId, activeTheme };
}

export function hasActiveChromeSlot(slot: GuiChromeSlotId): boolean {
  const { hostID, themeId, activeTheme } = activeWindowChromeScope();
  return activeChromeSlot(hostID, themeId, slot, activeTheme) !== undefined;
}

export function replacesChatAmbientBackdrop(): boolean {
  const { hostID, themeId, activeTheme } = activeWindowChromeScope();
  const replaces = (slot: 'window.backdrop' | 'workspace.backdrop') => {
    const spec = activeChromeSlot(hostID, themeId, slot, activeTheme);
    return !!spec && !spec.overlay;
  };
  return replaces('window.backdrop') || replaces('workspace.backdrop');
}

export function activeChromeHeaderScrimMode(): GuiChromeHeaderScrimMode | undefined {
  const { hostID, themeId, activeTheme } = activeWindowChromeScope();
  return activeChromeHeaderScrim(hostID, themeId, activeTheme);
}

function resolveColorVariant(
  variant: GuiChromeColorVariant | undefined,
  dark: boolean,
): string | undefined {
  if (!variant) return undefined;
  const raw = dark ? variant.dark : variant.light;
  if (
    raw !== 'foreground' &&
    raw !== 'mutedForeground' &&
    raw !== 'primary' &&
    raw !== 'border' &&
    raw !== 'background'
  ) {
    return raw;
  }
  if (isMobileChrome() && typeof token === 'function') {
    switch (raw) {
      case 'foreground':
        return String(token('foreground'));
      case 'mutedForeground':
        return String(token('muted-foreground'));
      case 'primary':
        return String(token('primary'));
      case 'border':
        return String(token('border'));
      case 'background':
        return String(token('background'));
    }
  }
  const palette = desktopPalette();
  switch (raw) {
    case 'foreground':
      return palette.foreground;
    case 'mutedForeground':
      return palette.mutedForeground;
    case 'primary':
      return palette.primary;
    case 'border':
      return palette.border;
    case 'background':
      return palette.background;
  }
}

function resolveGradientVariant(
  variant: GuiChromeGradientVariant | undefined,
  dark: boolean,
): string | undefined {
  if (!variant) return undefined;
  return dark ? variant.dark : variant.light;
}

function supportsMaskImage(): boolean {
  const os = platform?.os;
  return os === undefined || os === 'macos' || os === 'ios' || os === 'web';
}

function isMobileChrome(): boolean {
  const os = platform?.os;
  return os === 'ios' || os === 'android';
}

function fallbackViewportSize(): { width: number; height: number } {
  try {
    const size = typeof windowSize === 'function' ? windowSize() : undefined;
    if (size && size.width > 0 && size.height > 0) return size;
  } catch { /* Unit test stubs may omit windowSize. */ }
  return { width: 1280, height: 800 };
}

type TileCell = Readonly<{ key: string; col: number; row: number }>;

const tileGridCache = new Map<string, readonly TileCell[]>();

function getTileCells(cols: number, rows: number): readonly TileCell[] {
  const key = `${cols}x${rows}`;
  const cached = tileGridCache.get(key);
  if (cached) return cached;
  const cells: TileCell[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      cells.push(Object.freeze({ key: `${row},${col}`, col, row }));
    }
  }
  const frozen = Object.freeze(cells);
  if (tileGridCache.size >= 32) {
    const oldest = tileGridCache.keys().next().value;
    if (oldest !== undefined) tileGridCache.delete(oldest);
  }
  tileGridCache.set(key, frozen);
  return frozen;
}

function buildTileLayout(
  containerWidth: number,
  containerHeight: number,
  tileWidth: number,
  tileHeight: number,
): Readonly<{ startX: number; cells: readonly TileCell[] }> {
  const w = Math.max(1, containerWidth);
  const h = Math.max(1, containerHeight);
  const tw = Math.max(16, tileWidth);
  const th = Math.max(16, tileHeight);
  const cols = Math.min(MAX_TILES_PER_AXIS, Math.max(1, Math.ceil(w / tw)));
  const rows = Math.min(MAX_TILES_PER_AXIS, Math.max(1, Math.ceil(h / th)));
  const startX = Math.round((w - cols * tw) / 2);
  return { startX, cells: getTileCells(cols, rows) };
}

function resolveDim(value: GuiChromeDimension | undefined, scale: number): number | `${number}%` | undefined {
  if (typeof value === 'number') return scale === 1 ? value : Math.round(value * scale);
  if (typeof value === 'string' && value.endsWith('%')) return value as `${number}%`;
  return undefined;
}

function resolveLayerBurstPadding(
  layer: GuiChromeLayer,
  width: number | `${number}%` | undefined,
  height: number | `${number}%` | undefined,
  isTiled: boolean,
): Readonly<{ x: number; y: number }> {
  const anchor = layer.anchor ?? 'top-left';
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    width <= 0 ||
    height <= 0 ||
    anchor === 'fill' ||
    anchor === 'inline' ||
    isTiled ||
    layer.shader
  ) {
    return { x: 0, y: 0 };
  }
  const specs: GuiChromeMotionSpec[] = [];
  if (layer.triggerMotion) specs.push(layer.triggerMotion);
  if (layer.onPress?.type === 'playMotion' && layer.onPress.selfMotion) {
    specs.push(layer.onPress.selfMotion);
  }
  if (specs.length === 0) return { x: 0, y: 0 };

  const ox = width / 2;
  const oy = height / 2;
  const corners = [
    [0, 0],
    [width, 0],
    [0, height],
    [width, height],
  ] as const;
  let maxOverX = 0;
  let maxOverY = 0;

  for (const spec of specs) {
    for (const kf of spec.keyframes) {
      const rad = ((kf.rotate ?? 0) * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const sx = kf.scale ?? 1;
      const sy = kf.scale ?? 1;
      const tx = kf.translateX ?? 0;
      const ty = kf.translateY ?? 0;
      for (const [cx, cy] of corners) {
        const dx = (cx - ox) * sx;
        const dy = (cy - oy) * sy;
        const rx = ox + dx * cos - dy * sin + tx;
        const ry = oy + dx * sin + dy * cos + ty;
        maxOverX = Math.max(maxOverX, -rx, rx - width);
        maxOverY = Math.max(maxOverY, -ry, ry - height);
      }
    }
  }

  return {
    x: maxOverX > 0 ? Math.ceil(maxOverX + 2) : 0,
    y: maxOverY > 0 ? Math.ceil(maxOverY + 2) : 0,
  };
}

function buildAnchorStyle(layer: GuiChromeLayer, scale: number, padX = 0, padY = 0): ViewStyle {
  const anchor = layer.anchor ?? 'top-left';
  const w = resolveDim(layer.width, scale);
  const h = resolveDim(layer.height, scale);
  const x = resolveDim(layer.x, scale);
  const y = resolveDim(layer.y, scale);
  const paddedW = typeof w === 'number' && padX > 0 ? w + padX * 2 : w;
  const paddedH = typeof h === 'number' && padY > 0 ? h + padY * 2 : h;
  const sizeStyle: ViewStyle = {
    ...(paddedW !== undefined ? { width: paddedW } : {}),
    ...(paddedH !== undefined ? { height: paddedH } : {}),
    ...(layer.zIndex !== undefined ? { zIndex: layer.zIndex } : {}),
  };
  if (anchor === 'inline') {
    return {
      flexShrink: 0,
      ...sizeStyle,
    };
  }
  if (anchor === 'fill') {
    return {
      position: 'absolute',
      top: y ?? 0,
      left: x ?? 0,
      right: 0,
      bottom: 0,
      ...sizeStyle,
    };
  }
  const offsetAxis = (
    raw: number | `${number}%` | undefined,
    pad: number,
    marginKey: 'marginLeft' | 'marginRight' | 'marginTop' | 'marginBottom',
  ): { value: number | `${number}%`; margin?: ViewStyle } => {
    if (pad <= 0) return { value: raw ?? 0 };
    if (typeof raw === 'string') return { value: raw, margin: { [marginKey]: -pad } };
    return { value: (raw ?? 0) - pad };
  };
  if (anchor === 'top-right') {
    const ox = offsetAxis(x, padX, 'marginRight');
    const oy = offsetAxis(y, padY, 'marginTop');
    return { position: 'absolute', right: ox.value, top: oy.value, ...ox.margin, ...oy.margin, ...sizeStyle };
  }
  if (anchor === 'bottom-left') {
    const ox = offsetAxis(x, padX, 'marginLeft');
    const oy = offsetAxis(y, padY, 'marginBottom');
    return { position: 'absolute', left: ox.value, bottom: oy.value, ...ox.margin, ...oy.margin, ...sizeStyle };
  }
  if (anchor === 'bottom-right') {
    const ox = offsetAxis(x, padX, 'marginRight');
    const oy = offsetAxis(y, padY, 'marginBottom');
    return { position: 'absolute', right: ox.value, bottom: oy.value, ...ox.margin, ...oy.margin, ...sizeStyle };
  }
  if (anchor === 'top-center') {
    const oy = offsetAxis(y, padY, 'marginTop');
    return { position: 'absolute', left: 0, right: 0, top: oy.value, alignItems: 'center', ...oy.margin, ...sizeStyle };
  }
  if (anchor === 'bottom-center') {
    const oy = offsetAxis(y, padY, 'marginBottom');
    return { position: 'absolute', left: 0, right: 0, bottom: oy.value, alignItems: 'center', ...oy.margin, ...sizeStyle };
  }
  const ox = offsetAxis(x, padX, 'marginLeft');
  const oy = offsetAxis(y, padY, 'marginTop');
  return { position: 'absolute', left: ox.value, top: oy.value, ...ox.margin, ...oy.margin, ...sizeStyle };
}

function scaleKeyframesOpacity(spec: GuiChromeMotionSpec, factor: number): GuiChromeMotionSpec {
  if (factor >= 0.999) return spec;
  return {
    ...spec,
    keyframes: spec.keyframes.map(frame =>
      frame.opacity === undefined ? frame : { ...frame, opacity: frame.opacity * factor },
    ),
  };
}

function isMotionSpec(style: GuiChromeStateStyle | undefined): style is GuiChromeMotionSpec {
  return !!style && 'keyframes' in style;
}

function playMotionSpec(motion: ReturnType<typeof createMotion>, spec: GuiChromeMotionSpec): void {
  motion.stop();
  void motion.play(
    { keyframes: [...spec.keyframes] },
    {
      duration: spec.duration,
      ...(spec.easing ? { easing: spec.easing } : {}),
      ...(spec.iterations !== undefined ? { iterations: spec.iterations } : {}),
      ...(spec.delay !== undefined ? { delay: spec.delay } : {}),
    },
  );
}

const DEFAULT_SHADER_FPS = 12;
const DEFAULT_SHADER_RENDER_SCALE = 0.5;

function canRunRuntimeShader(): boolean {
  if (platform.os === 'android') return false;
  return typeof shadersAvailable === 'function' && shadersAvailable() && Shader !== undefined;
}

function ChromeShaderLayerView(props: {
  spec: GuiChromeShaderSpec;
  active: () => boolean;
  onError: () => void;
}) {
  if (platform.os === 'android') return null;
  const { spec } = props;
  const mobile = isMobileChrome();
  const elapsed = signal(0);
  const fps = Math.min(15, Math.max(1, spec.fps ?? DEFAULT_SHADER_FPS));
  const intervalMs = Math.ceil(1000 / fps);
  const renderScale = Math.min(1, Math.max(0.25, spec.renderScale ?? DEFAULT_SHADER_RENDER_SCALE));

  if (spec.timeUniform && !mobile) {
    let clock = 0;
    effect(() => {
      const running = props.active() && lifecycle() !== 'background' && !reduceMotion();
      if (!running || typeof setInterval !== 'function') return;
      let lastTickAt = Date.now();
      const timer = setInterval(() => {
        const now = Date.now();
        clock += Math.min(0.25, Math.max(0, (now - lastTickAt) / 1000));
        lastTickAt = now;
        elapsed.set(clock);
      }, intervalMs);
      return () => clearInterval(timer);
    });
  }

  const uniforms = (): Record<string, number | string> => {
    const dark = activeChromeDark();
    const out: Record<string, number | string> = {};
    if (spec.uniforms) {
      for (const [key, value] of Object.entries(spec.uniforms)) {
        if (typeof value === 'number') {
          out[key] = value;
        } else if (typeof value.dark === 'number') {
          out[key] = dark ? value.dark : (value.light as number);
        } else {
          const resolved = resolveColorVariant(value as GuiChromeColorVariant, dark);
          if (resolved !== undefined) out[key] = resolved;
        }
      }
    }
    if (spec.reducedUniform) {
      out[spec.reducedUniform] = reduceMotion() ? 1 : 0;
    }
    if (spec.timeUniform) {
      out[spec.timeUniform] = mobile || reduceMotion() ? 0 : elapsed();
    }
    return out;
  };

  return (
    <Shader
      source={spec.wgsl}
      paused={mobile || !props.active() || lifecycle() === 'background' || reduceMotion()}
      uniforms={uniforms()}
      renderScale={renderScale}
      onError={props.onError}
      accessible={false}
      accessibilityElementsHidden
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        pointerEvents: 'none',
        backgroundColor: 'transparent',
      }}
    />
  );
}

function ChromeSlotLayerView(props: {
  layer: GuiChromeLayer;
  active: () => boolean;
  quiet: boolean;
  nonInteractive?: boolean;
  scale: number;
  containerSize: () => { width: number; height: number };
  stateName: () => string | undefined;
  registerTrigger: (id: string, fn: () => void) => () => void;
  onAction: (action: GuiChromeLayerAction, playSelf: (spec: GuiChromeMotionSpec) => void) => void;
}) {
  const { layer } = props;
  const mobile = isMobileChrome();
  if (mobile && layer.opacity === 0 && !layer.triggerOnly && !layer.onPress) {
    return null;
  }
  const hasAmbientMotion = !mobile && !layer.triggerOnly && !!(layer.motion || layer.stateMotions);
  const hasBurstMotion = !!(layer.triggerOnly || layer.onPress || layer.triggerMotion);
  const unmaskedScale = layer.mask && !supportsMaskImage() ? 0.65 : 1;
  const quietScale = (props.quiet && layer.quietOpacity !== undefined ? layer.quietOpacity : 1) * unmaskedScale;
  const initialAmbientOpacity =
    layer.opacity !== undefined
      ? layer.opacity * quietScale
      : props.quiet && layer.quietOpacity !== undefined
        ? layer.quietOpacity
        : undefined;
  const ambient = hasAmbientMotion
    ? createMotion(initialAmbientOpacity !== undefined ? { initial: { opacity: initialAmbientOpacity } } : undefined)
    : null;
  const burst = hasBurstMotion ? createMotion(layer.triggerOnly ? { initial: { opacity: 0 } } : undefined) : null;
  // Keep mobile chrome steady and loaded once without continuous blinking/drifting loops.
  // Desktop visible-but-unfocused (`inactive`) windows keep animating smoothly and only pause in `background`.
  const ambientMotionEnabled = memo(() => hasAmbientMotion && !reduceMotion());
  const moving = memo(() => ambientMotionEnabled() && props.active() && lifecycle() !== 'background');

  const activeAmbientSpec = (): GuiChromeStateStyle | undefined => {
    if (layer.stateMotions) {
      const st = props.stateName();
      if (st && st in layer.stateMotions) {
        return layer.stateMotions[st];
      }
    }
    return layer.motion;
  };

  if (ambient) {
    let runningSpec: GuiChromeMotionSpec | null = null;
    let hasStarted = false;
    effect(() => {
      const spec = activeAmbientSpec();
      if (!ambientMotionEnabled() || !isMotionSpec(spec)) {
        runningSpec = null;
        if (hasStarted) {
          hasStarted = false;
          ambient.stop();
          ambient.reset?.();
        }
        return;
      }
      if (!moving()) {
        if (runningSpec !== null) {
          runningSpec = null;
          ambient.stop();
        }
        return;
      }
      if (runningSpec === spec) return;
      runningSpec = spec;
      hasStarted = true;
      playMotionSpec(ambient, scaleKeyframesOpacity(spec, quietScale));
    });
    effect(() => () => {
      runningSpec = null;
      hasStarted = false;
      ambient.stop();
    });
  }

  if (burst && layer.triggerMotion) {
    effect(() => {
      const fire = () => {
        if (reduceMotion() || !layer.triggerMotion) return;
        playMotionSpec(burst, scaleKeyframesOpacity(layer.triggerMotion, quietScale));
      };
      const unregister = props.registerTrigger(layer.id, fire);
      return () => {
        unregister();
        burst.stop();
      };
    });
  } else if (burst) {
    effect(() => () => { burst.stop(); });
  }

  const playSelf = (spec: GuiChromeMotionSpec) => {
    if (!burst || reduceMotion()) return;
    playMotionSpec(burst, spec);
  };

  const staticOpacity = (): number | undefined => {
    if (layer.triggerOnly) return undefined;
    const spec = activeAmbientSpec();
    if (spec && !isMotionSpec(spec)) {
      return spec.opacity * quietScale;
    }
    if (ambientMotionEnabled() && isMotionSpec(spec)) return undefined;
    if (layer.opacity !== undefined) return layer.opacity * quietScale;
    if (props.quiet && layer.quietOpacity !== undefined) return layer.quietOpacity;
    return undefined;
  };

  const src = memo(() => {
    if (!layer.asset) return undefined;
    return activeChromeDark() ? layer.asset.dark : layer.asset.light;
  });
  const tintColor = memo(() => resolveColorVariant(layer.tintColor, activeChromeDark()));
  const fillColor = memo(() => resolveColorVariant(layer.fill, activeChromeDark()));
  const gradientBg = memo(() => resolveGradientVariant(layer.gradient, activeChromeDark()));
  const maskImg = memo(() => (supportsMaskImage() ? resolveGradientVariant(layer.mask, activeChromeDark()) : undefined));
  const w = resolveDim(layer.width, props.scale);
  const h = resolveDim(layer.height, props.scale);
  const isTiled = layer.fit === 'tile' && !!layer.asset;
  const burstPad = resolveLayerBurstPadding(layer, w, h, isTiled);
  const hasBurstPad = burstPad.x > 0 || burstPad.y > 0;
  const isCenteredAnchor = layer.anchor === 'top-center' || layer.anchor === 'bottom-center';
  const anchorStyle = buildAnchorStyle(layer, props.scale, burstPad.x, burstPad.y);
  const tileW = Math.max(16, Math.round((layer.tileWidth ?? DEFAULT_TILE_SIZE) * props.scale));
  const tileH = Math.max(16, Math.round((layer.tileHeight ?? DEFAULT_TILE_SIZE) * props.scale));
  const tileLayout = isTiled
    ? memo(() => {
        const size = props.containerSize();
        return buildTileLayout(size.width, size.height, tileW, tileH);
      })
    : null;
  const imgStyle = (): ViewStyle => {
    const tint = tintColor();
    return {
      width: w ?? '100%',
      height: h ?? '100%',
      ...(layer.fit && layer.fit !== 'tile' ? { objectFit: layer.fit } : {}),
      ...(tint ? { tintColor: tint } : {}),
      pointerEvents: 'none',
    };
  };
  const interactive = !props.nonInteractive && !!layer.onPress;
  const outerStyle = (): ViewStyle => {
    const op = staticOpacity();
    const spec = hasAmbientMotion ? activeAmbientSpec() : undefined;
    const useAmbientStyle = !!ambient && ambientMotionEnabled() && isMotionSpec(spec);
    const mask = maskImg();
    return {
      ...anchorStyle,
      pointerEvents: interactive ? 'box-none' : 'none',
      ...(mask ? { maskImage: mask } : {}),
      ...(useAmbientStyle ? ambient.style : op !== undefined ? { opacity: op } : {}),
    };
  };

  const shaderFailed = layer.shader ? signal(false) : null;
  const shaderActive = () => !!layer.shader && canRunRuntimeShader() && !(shaderFailed && shaderFailed());

  const innerStyle = (): ViewStyle => {
    const useFallbackPaint = !shaderActive();
    const bg = useFallbackPaint ? fillColor() : undefined;
    const grad = useFallbackPaint ? gradientBg() : undefined;
    const innerW = layer.shader && typeof w === 'string' ? '100%' : w;
    const innerH = layer.shader && typeof h === 'string' ? '100%' : h;
    const fillsBox = layer.anchor === 'fill' || isTiled || !!layer.shader || (!!grad && innerW === undefined) || (!!bg && innerW === undefined);
    return {
      ...(innerW !== undefined ? { width: innerW } : fillsBox ? { width: '100%' } : {}),
      ...(innerH !== undefined ? { height: innerH } : fillsBox ? { height: '100%' } : {}),
      ...(hasBurstPad
        ? isCenteredAnchor
          ? { marginTop: burstPad.y }
          : { position: 'absolute', left: burstPad.x, top: burstPad.y }
        : {}),
      ...(isTiled || layer.shader ? { position: 'relative', overflow: 'hidden' } : {}),
      ...(bg ? { backgroundColor: bg } : {}),
      ...(grad ? { backgroundImage: grad } : {}),
      pointerEvents: interactive ? 'auto' : 'none',
      ...(burst ? burst.style : {}),
    };
  };

  // Mount Image views once per layer so appearance/palette updates only update props without remount/fade reloads.
  const shaderNode = layer.shader ? (
    <If when={shaderActive()}>
      <ChromeShaderLayerView
        spec={layer.shader}
        active={props.active}
        onError={() => shaderFailed?.set(true)}
      />
    </If>
  ) : null;

  const imageNode = isTiled && tileLayout ? (
    <View style={{ position: 'absolute', left: tileLayout().startX, top: 0, pointerEvents: 'none' }}>
      <Each of={tileLayout().cells} key={tile => tile.key}>
        {tile => (
          <Image
            accessible={false}
            fadeDuration={0}
            src={src()}
            style={{
              position: 'absolute',
              left: tile().col * tileW,
              top: tile().row * tileH,
              width: tileW,
              height: tileH,
              objectFit: 'fill',
              ...(tintColor() ? { tintColor: tintColor() } : {}),
              pointerEvents: 'none',
            }}
          />
        )}
      </Each>
    </View>
  ) : layer.asset ? (
    <Image accessible={false} fadeDuration={0} src={src()} style={imgStyle()} />
  ) : null;

  if (interactive) {
    return (
      <View style={outerStyle()}>
        <View
          testID={`chrome-layer-${layer.id}`}
          accessible={false}
          focusable={false}
          onPress={() => props.onAction(layer.onPress!, playSelf)}
          style={innerStyle()}
        >
          {shaderNode}
          {imageNode}
        </View>
      </View>
    );
  }

  return (
    <View style={outerStyle()}>
      <View style={innerStyle()}>
        {shaderNode}
        {imageNode}
      </View>
    </View>
  );
}

function ChromeSlotMounted(props: {
  slot: GuiChromeSlotId;
  spec: () => GuiChromeSlotSpec;
  active: () => boolean;
  quiet: boolean;
  scale: number;
  testID?: string;
  containerStyle?: ViewStyle;
}) {
  const stateIndex = signal(0);
  const layoutSize = signal<{ width: number; height: number } | null>(null);
  const initialSpec = readUntracked(props.spec);
  const slotMotion = initialSpec.onPress ? createMotion() : null;
  const triggers = new Map<string, () => void>();
  const hasTiledLayer = () => props.spec().layers.some(layer => layer.fit === 'tile' && !!layer.asset);
  const containerSize = () => layoutSize() ?? fallbackViewportSize();
  const currentState = () => {
    const states = props.spec().states;
    if (!states || states.length === 0) return undefined;
    return states[stateIndex() % states.length];
  };

  if (slotMotion) {
    effect(() => () => { slotMotion.stop(); });
  }

  const registerTrigger = (id: string, fn: () => void) => {
    triggers.set(id, fn);
    return () => { if (triggers.get(id) === fn) triggers.delete(id); };
  };

  const handleAction = (action: GuiChromeLayerAction, playSelf?: (spec: GuiChromeMotionSpec) => void) => {
    if (action.type === 'cycleState') {
      const len = props.spec().states?.length ?? 0;
      if (len > 1) stateIndex.set((stateIndex() + 1) % len);
      if (slotMotion && !reduceMotion() && action.feedbackMotion) {
        playMotionSpec(slotMotion, action.feedbackMotion);
      }
      return;
    }
    if (action.selfMotion) {
      if (playSelf) playSelf(action.selfMotion);
      else if (slotMotion && !reduceMotion()) playMotionSpec(slotMotion, action.selfMotion);
    }
    if (action.triggerLayerIds) {
      for (const id of action.triggerLayerIds) {
        triggers.get(id)?.();
      }
    }
  };

  const nonInteractive = () => props.containerStyle?.pointerEvents === 'none';
  const slotInteractive = () => !nonInteractive() && !!props.spec().onPress;
  const baseStyle = (): ViewStyle => {
    const s = props.spec();
    const w = resolveDim(s.width, props.scale);
    const h = resolveDim(s.height, props.scale);
    return {
      ...(w !== undefined ? { width: w } : {}),
      ...(h !== undefined ? { height: h } : {}),
      ...(s.marginTop !== undefined ? { marginTop: s.marginTop } : {}),
      ...(s.marginBottom !== undefined ? { marginBottom: s.marginBottom } : {}),
      ...props.containerStyle,
      pointerEvents: nonInteractive()
        ? 'none'
        : slotInteractive()
          ? 'auto'
          : (props.containerStyle?.pointerEvents ?? 'box-none'),
      ...(slotMotion && slotInteractive() ? slotMotion.style : {}),
    };
  };

  return (
    <View
      testID={props.testID ?? `chrome-slot-${props.slot}`}
      accessible={false}
      focusable={false}
      onLayout={
        hasTiledLayer()
          ? e => {
              const nextW = Math.round(e.bounds.size.width);
              const nextH = Math.round(e.bounds.size.height);
              if (nextW <= 0 || nextH <= 0) return;
              const prev = layoutSize();
              // On mobile, keyboard show/hide only shrinks height temporarily; keep max covered height so bottom tiles never thrash.
              const stableH = isMobileChrome() && prev && prev.width === nextW ? Math.max(prev.height, nextH) : nextH;
              if (!prev || prev.width !== nextW || prev.height !== stableH) {
                layoutSize.set({ width: nextW, height: stableH });
              }
            }
          : undefined
      }
      onPress={
        slotInteractive()
          ? () => {
              const action = props.spec().onPress;
              if (action) handleAction(action);
            }
          : undefined
      }
      style={baseStyle()}
    >
      <Each
        of={props.spec().layers}
        key={layer => layer.shader ? JSON.stringify(layer) :
          `${layer.id}:${layer.fit ?? ''}:${layer.asset?.dark.slice(-12) ?? ''}:${layer.asset?.light.slice(-12) ?? ''}:${layer.gradient?.dark.slice(-12) ?? ''}:${layer.fill?.dark ?? ''}`
        }
      >
        {layer => (
          <ChromeSlotLayerView
            layer={layer()}
            active={props.active}
            quiet={props.quiet}
            nonInteractive={nonInteractive()}
            scale={props.scale}
            containerSize={containerSize}
            stateName={currentState}
            registerTrigger={registerTrigger}
            onAction={handleAction}
          />
        )}
      </Each>
    </View>
  );
}

/**
 * Generic plugin-driven chrome decoration slot renderer (Desktop + Mobile).
 * Zero-cost when no active plugin registers a decoration matching the current theme.
 */
export function DesktopChromeSlot(props: {
  slot: GuiChromeSlotId;
  active?: () => boolean;
  /** Defer initial mount until `active()` is first true for the current theme, then keep mounted to avoid reload flicker. */
  lazy?: boolean;
  quiet?: boolean;
  compact?: boolean;
  scale?: number;
  testID?: string;
  containerStyle?: ViewStyle;
}) {
  const active = props.active ?? (() => true);
  const scale = () => props.scale ?? (props.compact ? 0.78 : 1);
  const spec = memo(() => {
    const { hostID, themeId, activeTheme } = activeWindowChromeScope();
    return activeChromeSlot(hostID, themeId, props.slot, activeTheme);
  });
  const latchedSpec = props.lazy ? signal<GuiChromeSlotSpec | null>(null) : null;
  if (latchedSpec) {
    effect(() => {
      const current = spec();
      if (!current) {
        if (readUntracked(latchedSpec) !== null) latchedSpec.set(null);
        return;
      }
      if (latchedSpec() === current) return;
      if (active()) latchedSpec.set(current);
    });
  }
  const mountedSpec = latchedSpec
    ? memo(() => {
        const current = spec();
        if (!current) return undefined;
        if (latchedSpec() === current) return current;
        return active() ? current : undefined;
      })
    : spec;
  return (
    <If when={mountedSpec()}>
      {resolved => (
        <ChromeSlotMounted
          slot={props.slot}
          spec={resolved}
          active={active}
          quiet={!!props.quiet}
          scale={scale()}
          testID={props.testID}
          containerStyle={props.containerStyle}
        />
      )}
    </If>
  );
}
