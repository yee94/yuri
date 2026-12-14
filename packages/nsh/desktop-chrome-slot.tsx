import {
  createMotion,
  effect,
  Image,
  lifecycle,
  reduceMotion,
  signal,
  View,
  type ViewStyle,
} from 'nsh';
import type {
  GuiChromeDimension,
  GuiChromeLayer,
  GuiChromeLayerAction,
  GuiChromeMotionSpec,
  GuiChromeSlotId,
  GuiChromeSlotSpec,
  GuiChromeStateStyle,
} from '../ui/src/lib/gui-plugins/chrome-decorations';
import { nativeAppearance } from './appearance';
import { activeChromeSlot } from './chrome-decorations-catalog';
import { desktopPalette } from './desktop-theme';

function activeWindowChromeScope(): { hostID: string | undefined; themeId: string | undefined } {
  const appearance = nativeAppearance.current();
  const dark = desktopPalette().dark;
  const variant = dark ? 'dark' : 'light';
  const themeId = appearance?.webTheme?.[variant]?.metadata?.id ?? appearance?.themeIDs?.[variant];
  const hostID = appearance?.sourceHost?.hostID;
  return { hostID, themeId };
}

export function hasActiveChromeSlot(slot: GuiChromeSlotId): boolean {
  const { hostID, themeId } = activeWindowChromeScope();
  return activeChromeSlot(hostID, themeId, slot) !== undefined;
}

function resolveDim(value: GuiChromeDimension | undefined, scale: number): number | `${number}%` | undefined {
  if (typeof value === 'number') return scale === 1 ? value : Math.round(value * scale);
  if (typeof value === 'string' && value.endsWith('%')) return value as `${number}%`;
  return undefined;
}

function buildAnchorStyle(layer: GuiChromeLayer, scale: number): ViewStyle {
  const anchor = layer.anchor ?? 'top-left';
  const w = resolveDim(layer.width, scale);
  const h = resolveDim(layer.height, scale);
  const x = resolveDim(layer.x, scale);
  const y = resolveDim(layer.y, scale);
  const sizeStyle: ViewStyle = {
    ...(w !== undefined ? { width: w } : {}),
    ...(h !== undefined ? { height: h } : {}),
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
  if (anchor === 'top-right') {
    return { position: 'absolute', right: x ?? 0, top: y ?? 0, ...sizeStyle };
  }
  if (anchor === 'bottom-left') {
    return { position: 'absolute', left: x ?? 0, bottom: y ?? 0, ...sizeStyle };
  }
  if (anchor === 'bottom-right') {
    return { position: 'absolute', right: x ?? 0, bottom: y ?? 0, ...sizeStyle };
  }
  if (anchor === 'top-center') {
    return { position: 'absolute', left: 0, right: 0, top: y ?? 0, alignItems: 'center', ...sizeStyle };
  }
  if (anchor === 'bottom-center') {
    return { position: 'absolute', left: 0, right: 0, bottom: y ?? 0, alignItems: 'center', ...sizeStyle };
  }
  return { position: 'absolute', left: x ?? 0, top: y ?? 0, ...sizeStyle };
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

function ChromeSlotLayerView(props: {
  layer: GuiChromeLayer;
  active: () => boolean;
  quiet: boolean;
  scale: number;
  stateName: () => string | undefined;
  registerTrigger: (id: string, fn: () => void) => () => void;
  onAction: (action: GuiChromeLayerAction, playSelf: (spec: GuiChromeMotionSpec) => void) => void;
}) {
  const { layer } = props;
  const ambient = createMotion(layer.triggerOnly ? { initial: { opacity: 0 } } : undefined);
  const burst = createMotion(layer.triggerOnly ? { initial: { opacity: 0 } } : undefined);
  const moving = () => props.active() && lifecycle() === 'active' && !reduceMotion();
  const quietScale = () => (props.quiet && layer.quietOpacity !== undefined ? layer.quietOpacity : 1);

  const activeAmbientSpec = (): GuiChromeStateStyle | undefined => {
    const st = props.stateName();
    if (st && layer.stateMotions && st in layer.stateMotions) {
      return layer.stateMotions[st];
    }
    return layer.motion;
  };

  effect(() => {
    if (layer.triggerOnly) return;
    const spec = activeAmbientSpec();
    if (!moving() || !isMotionSpec(spec)) {
      ambient.stop();
      return;
    }
    playMotionSpec(ambient, scaleKeyframesOpacity(spec, quietScale()));
    return () => { ambient.stop(); };
  });

  effect(() => {
    const fire = () => {
      if (reduceMotion() || !layer.triggerMotion) return;
      playMotionSpec(burst, scaleKeyframesOpacity(layer.triggerMotion, quietScale()));
    };
    const unregister = props.registerTrigger(layer.id, fire);
    return () => {
      unregister();
      burst.stop();
    };
  });

  const playSelf = (spec: GuiChromeMotionSpec) => {
    if (reduceMotion()) return;
    playMotionSpec(burst, spec);
  };

  const staticOpacity = (): number | undefined => {
    if (layer.triggerOnly) return undefined;
    const spec = activeAmbientSpec();
    if (spec && !isMotionSpec(spec)) {
      return spec.opacity * quietScale();
    }
    if (moving() && isMotionSpec(spec)) return undefined;
    if (layer.opacity !== undefined) return layer.opacity * quietScale();
    if (props.quiet && layer.quietOpacity !== undefined) return layer.quietOpacity;
    return undefined;
  };

  const src = () => (desktopPalette().dark ? layer.asset.dark : layer.asset.light);
  const w = resolveDim(layer.width, props.scale);
  const h = resolveDim(layer.height, props.scale);
  const imgStyle: ViewStyle = {
    width: w ?? '100%',
    height: h ?? '100%',
    pointerEvents: 'none',
  };
  const outerStyle = (): ViewStyle => {
    const op = staticOpacity();
    const spec = activeAmbientSpec();
    const useAmbientStyle = !layer.triggerOnly && moving() && isMotionSpec(spec);
    return {
      ...buildAnchorStyle(layer, props.scale),
      pointerEvents: layer.onPress ? 'box-none' : 'none',
      ...(useAmbientStyle ? ambient.style : op !== undefined ? { opacity: op } : {}),
    };
  };

  const interactive = !!layer.onPress;
  const innerStyle = (): ViewStyle => ({
    ...(w !== undefined ? { width: w } : layer.anchor === 'fill' ? { width: '100%' } : {}),
    ...(h !== undefined ? { height: h } : layer.anchor === 'fill' ? { height: '100%' } : {}),
    pointerEvents: interactive ? 'auto' : 'none',
    ...(layer.triggerOnly || interactive || layer.triggerMotion ? burst.style : {}),
  });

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
          <Image accessible={false} src={src()} style={imgStyle} />
        </View>
      </View>
    );
  }

  return (
    <View style={outerStyle()}>
      <View style={innerStyle()}>
        <Image accessible={false} src={src()} style={imgStyle} />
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
  const slotMotion = createMotion();
  const triggers = new Map<string, () => void>();
  const currentState = () => {
    const states = props.spec().states;
    if (!states || states.length === 0) return undefined;
    return states[stateIndex() % states.length];
  };

  effect(() => () => { slotMotion.stop(); });

  const registerTrigger = (id: string, fn: () => void) => {
    triggers.set(id, fn);
    return () => { if (triggers.get(id) === fn) triggers.delete(id); };
  };

  const handleAction = (action: GuiChromeLayerAction, playSelf?: (spec: GuiChromeMotionSpec) => void) => {
    if (action.type === 'cycleState') {
      const len = props.spec().states?.length ?? 0;
      if (len > 1) stateIndex.set((stateIndex() + 1) % len);
      if (!reduceMotion() && action.feedbackMotion) {
        playMotionSpec(slotMotion, action.feedbackMotion);
      }
      return;
    }
    if (action.selfMotion) {
      if (playSelf) playSelf(action.selfMotion);
      else if (!reduceMotion()) playMotionSpec(slotMotion, action.selfMotion);
    }
    if (action.triggerLayerIds) {
      for (const id of action.triggerLayerIds) {
        triggers.get(id)?.();
      }
    }
  };

  const slotInteractive = () => !!props.spec().onPress;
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
      pointerEvents: slotInteractive() ? 'auto' : (props.containerStyle?.pointerEvents ?? 'box-none'),
      ...(slotInteractive() ? slotMotion.style : {}),
    };
  };

  return (
    <View
      testID={props.testID ?? `chrome-slot-${props.slot}`}
      accessible={false}
      focusable={false}
      onPress={() => {
        const action = props.spec().onPress;
        if (action) handleAction(action);
      }}
      style={baseStyle()}
    >
      <Each of={props.spec().layers} key={layer => `${layer.id}:${layer.asset.dark.slice(-12)}:${layer.asset.light.slice(-12)}`}>
        {layer => (
          <ChromeSlotLayerView
            layer={layer()}
            active={props.active}
            quiet={props.quiet}
            scale={props.scale}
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
  quiet?: boolean;
  compact?: boolean;
  scale?: number;
  testID?: string;
  containerStyle?: ViewStyle;
}) {
  const active = props.active ?? (() => true);
  const scale = () => props.scale ?? (props.compact ? 0.78 : 1);
  const spec = () => {
    const { hostID, themeId } = activeWindowChromeScope();
    return activeChromeSlot(hostID, themeId, props.slot);
  };
  return (
    <If when={spec()}>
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
