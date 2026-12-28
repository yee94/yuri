import {
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
  lifecycle,
  platform,
  reduceMotion,
  safeArea,
  signal,
  untracked,
  View,
  windowSize,
  type ViewStyle,
} from 'nsh';
import {
  buildChatAmbientArtworkUri,
  CHAT_AMBIENT_BACKDROP_PROFILES,
  pickChatAmbientBackdropId,
  remapChatAmbientTransformOrigin,
  resolveChatAmbientBackdropPresentation,
  resolveChatAmbientElementDimensions,
  resolveChatAmbientMotionPadding,
  shouldRealignChatAmbientBackdropForModel,
  type ChatAmbientAnchor,
  type ChatAmbientBackdropId,
  type ChatAmbientElementRole,
  type ChatAmbientModelHint,
  type ChatAmbientMotionTrack,
  type ChatAmbientSceneElement,
  type ChatAmbientScenePart,
} from '../ui/src/lib/chatAmbientBackdrop';
import { nativeAppearance } from './appearance';
import { colorScheme } from './appearance-colors';
import {
  bindChatAmbientBackdropSession,
  chatAmbientBackdropEnabled,
  chatAmbientBackdropLoaded,
  loadChatAmbientBackdropPreference,
  loadChatAmbientBackdropSessions,
  peekBoundChatAmbientBackdropSession,
  resolveChatAmbientBackdropSession,
} from './chat-ambient-backdrop-preference';

export { bindChatAmbientBackdropSession };
import { replacesChatAmbientBackdrop } from './desktop-chrome-slot';
import { desktopPalette } from './desktop-theme';

const COMPACT_LAYOUT_BREAKPOINT = 600;
// Cap full-bleed SVG layout boxes so NSH rasterizes soft washes at 512px and glints at 1024px
// (instead of 4096px Retina IOSurfaces) while CoreAnimation GPU-scales them to fill the viewport.
const FULL_BLEED_LIGHT_MAX_LOGICAL_SIDE = 256;
const FULL_BLEED_GLINT_MAX_LOGICAL_SIDE = 512;
// Ambient scenes move < 2 pt/s over 8s–26s cycles; exact divisors of 120Hz ProMotion stay sub-pixel smooth
// while avoiding 120Hz WindowServer compositing when idle.
const AMBIENT_WASH_FRAME_RATE = 15;
const AMBIENT_ART_FRAME_RATE = 24;

function frameRateForRole(role: ChatAmbientElementRole): number {
  return role === 'light' || role === 'glint' ? AMBIENT_WASH_FRAME_RATE : AMBIENT_ART_FRAME_RATE;
}

function fullBleedRenderBounds(
  role: ChatAmbientElementRole,
  vp: Readonly<{ width: number; height: number }>,
): Readonly<{ width: number; height: number; scaleX: number; scaleY: number }> | undefined {
  const maxSide = role === 'light' ? FULL_BLEED_LIGHT_MAX_LOGICAL_SIDE : FULL_BLEED_GLINT_MAX_LOGICAL_SIDE;
  const longest = Math.max(vp.width, vp.height);
  if (!(longest > maxSide) || vp.width <= 0 || vp.height <= 0) return undefined;
  const scale = longest / maxSide;
  const width = Math.max(1, Math.round(vp.width / scale));
  const height = Math.max(1, Math.round(vp.height / scale));
  return {
    width,
    height,
    scaleX: vp.width / width,
    scaleY: vp.height / height,
  };
}

function isTouchSurface(): boolean {
  const os = platform?.os;
  return os === 'ios' || os === 'android';
}

function resolveDarkScheme(): boolean {
  if (platform?.desktop) return desktopPalette().dark;
  return colorScheme() === 'dark';
}

function fallbackViewport(): Readonly<{ width: number; height: number }> {
  try {
    const size = typeof windowSize === 'function' ? windowSize() : undefined;
    if (size && size.width > 0 && size.height > 0) return size;
  } catch { /* Unit test stubs may omit windowSize. */ }
  return isTouchSurface() ? { width: 390, height: 844 } : { width: 1120, height: 780 };
}

function readSafeInsets(): Readonly<{ top: number; bottom: number; left: number; right: number }> {
  try {
    const insets = typeof safeArea === 'function' ? safeArea() : undefined;
    if (insets) {
      return {
        top: Math.max(0, insets.top || 0),
        bottom: Math.max(0, insets.bottom || 0),
        left: Math.max(0, insets.left || 0),
        right: Math.max(0, insets.right || 0),
      };
    }
  } catch { /* Unit test stubs may omit safeArea. */ }
  return { top: 0, bottom: 0, left: 0, right: 0 };
}

function playTrack(
  motion: ReturnType<typeof createMotion>,
  track: ChatAmbientMotionTrack,
  frameRate: number,
): void {
  motion.stop();
  void motion.play(
    { keyframes: [...track.keyframes] },
    {
      duration: track.duration,
      easing: track.easing ?? 'easeInOut',
      iterations: 'infinite',
      frameRate,
      ...(track.delay !== undefined ? { delay: track.delay } : {}),
    },
  );
}

function parseStagePercent(pct: `${number}%`, axisSize: number): number {
  const value = Number.parseFloat(pct);
  return Number.isFinite(value) ? Math.round((axisSize * value) / 100) : 0;
}

function buildElementPositionStyle(
  anchor: ChatAmbientAnchor,
  x: `${number}%`,
  y: `${number}%`,
  stage: Readonly<{ width: number; height: number }>,
  width?: number,
  height?: number,
  padX = 0,
  padY = 0,
): ViewStyle {
  if (anchor === 'fill') {
    return {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      pointerEvents: 'none',
    };
  }
  const boxW = width !== undefined ? width + padX * 2 : undefined;
  const boxH = height !== undefined ? height + padY * 2 : undefined;
  const xOffset: number | `${number}%` = padX > 0 ? parseStagePercent(x, stage.width) - padX : x;
  const yOffset: number | `${number}%` = padY > 0 ? parseStagePercent(y, stage.height) - padY : y;
  if (anchor === 'top-center') {
    return {
      position: 'absolute',
      top: yOffset,
      left: 0,
      right: 0,
      height: boxH,
      alignItems: 'center',
      pointerEvents: 'none',
    };
  }
  if (anchor === 'bottom-center') {
    return {
      position: 'absolute',
      bottom: yOffset,
      left: 0,
      right: 0,
      height: boxH,
      alignItems: 'center',
      pointerEvents: 'none',
    };
  }
  if (anchor === 'top-right') {
    return { position: 'absolute', right: xOffset, top: yOffset, width: boxW, height: boxH, pointerEvents: 'none' };
  }
  if (anchor === 'bottom-left') {
    return { position: 'absolute', left: xOffset, bottom: yOffset, width: boxW, height: boxH, pointerEvents: 'none' };
  }
  if (anchor === 'bottom-right') {
    return { position: 'absolute', right: xOffset, bottom: yOffset, width: boxW, height: boxH, pointerEvents: 'none' };
  }
  return { position: 'absolute', left: xOffset, top: yOffset, width: boxW, height: boxH, pointerEvents: 'none' };
}

function ScenePartView(props: {
  sceneId: () => ChatAmbientBackdropId;
  part: () => ChatAmbientScenePart;
  role: ChatAmbientElementRole;
  fit: 'contain' | 'cover' | 'fill';
  fullBleedBounds?: () => Readonly<{ width: number; height: number; scaleX: number; scaleY: number }> | undefined;
  artBounds?: () => Readonly<{ width: number; height: number; padX: number; padY: number }> | undefined;
  dark: () => boolean;
  motionEnabled: () => boolean;
  canAnimate: () => boolean;
  loading: () => boolean;
  testID?: string;
}) {
  const hasMotion = () => Boolean(props.part().idle && props.part().loading);
  const motion = createMotion();
  let runningKey = '';
  let hasStarted = false;

  effect(() => {
    const part = props.part();
    const track = props.loading() ? part.loading : part.idle;
    const enabled = props.motionEnabled();
    const allowed = props.canAnimate() && Boolean(track);
    const id = props.sceneId();
    if (!enabled) {
      runningKey = '';
      if (hasStarted) {
        hasStarted = false;
        motion.stop();
        motion.reset?.();
      }
      return;
    }
    const nextKey = allowed ? `${id}:${part.id}:${props.loading() ? 'loading' : 'idle'}` : '';
    if (nextKey === runningKey) return;
    runningKey = nextKey;

    if (!allowed || !track) {
      if (hasStarted) motion.stop();
      return;
    }
    hasStarted = true;
    playTrack(motion, track, frameRateForRole(props.role));
  });

  cleanup(() => {
    runningKey = '';
    hasStarted = false;
    motion.stop();
  });

  const src = computed(() =>
    buildChatAmbientArtworkUri(props.sceneId(), props.part().artworkKey, props.dark()),
  );

  const imageStyle = () => {
    const scaled = props.fullBleedBounds?.();
    if (scaled) {
      return {
        position: 'absolute' as const,
        top: 0,
        left: 0,
        width: scaled.width,
        height: scaled.height,
        transformOrigin: '0% 0%',
        transform: [{ scaleX: scaled.scaleX }, { scaleY: scaled.scaleY }],
        objectFit: props.fit,
        pointerEvents: 'none' as const,
      };
    }
    const art = props.artBounds?.();
    if (art && (art.padX > 0 || art.padY > 0)) {
      return {
        position: 'absolute' as const,
        left: art.padX,
        top: art.padY,
        width: art.width,
        height: art.height,
        objectFit: props.fit,
        pointerEvents: 'none' as const,
      };
    }
    return {
      width: '100%' as const,
      height: '100%' as const,
      objectFit: props.fit,
      pointerEvents: 'none' as const,
    };
  };

  const partTransformOrigin = () => {
    const raw = props.part().transformOrigin;
    if (!raw) return undefined;
    const art = props.artBounds?.();
    if (!art) return raw;
    return remapChatAmbientTransformOrigin(raw, art.width, art.height, art.padX, art.padY);
  };

  return (
    <View
      testID={props.testID}
      accessible={false}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        pointerEvents: 'none',
        ...(partTransformOrigin() ? { transformOrigin: partTransformOrigin() } : {}),
        ...(props.motionEnabled() && hasMotion() ? motion.style : {}),
      }}
    >
      <Image
        accessible={false}
        fadeDuration={0}
        src={src()}
        style={imageStyle()}
      />
    </View>
  );
}

function SceneElementView(props: {
  sceneId: () => ChatAmbientBackdropId;
  element: () => ChatAmbientSceneElement;
  stageSize: () => Readonly<{ width: number; height: number }>;
  compact: () => boolean;
  dark: () => boolean;
  motionEnabled: () => boolean;
  canAnimate: () => boolean;
  loading: () => boolean;
  roleOpacity: (role: ChatAmbientElementRole) => number;
  opacityTransition: () => ViewStyle;
}) {
  const el = props.element;
  const rigMotion = createMotion();
  let rigRunningKey = '';
  let rigHasStarted = false;

  effect(() => {
    const element = el();
    const rig = element.rigMotion;
    const track = rig ? (props.loading() ? rig.loading : rig.idle) : undefined;
    const enabled = props.motionEnabled();
    const allowed = props.canAnimate() && Boolean(track);
    const id = props.sceneId();
    if (!enabled) {
      rigRunningKey = '';
      if (rigHasStarted) {
        rigHasStarted = false;
        rigMotion.stop();
        rigMotion.reset?.();
      }
      return;
    }
    const nextKey = allowed ? `${id}:${element.id}:rig:${props.loading() ? 'loading' : 'idle'}` : '';
    if (nextKey === rigRunningKey) return;
    rigRunningKey = nextKey;

    if (!allowed || !track) {
      if (rigHasStarted) rigMotion.stop();
      return;
    }
    rigHasStarted = true;
    playTrack(rigMotion, track, frameRateForRole(element.role));
  });

  cleanup(() => {
    rigRunningKey = '';
    rigHasStarted = false;
    rigMotion.stop();
  });

  const dims = computed(() => {
    const spec = el().size;
    if (!spec) return undefined;
    const vp = props.stageSize();
    return resolveChatAmbientElementDimensions(spec, vp.width, vp.height, props.compact());
  });
  const motionPad = computed(() => {
    const d = dims();
    if (!d) return { x: 0, y: 0 };
    return resolveChatAmbientMotionPadding(el(), d.width, d.height);
  });
  const artBounds = computed(() => {
    const d = dims();
    if (!d) return undefined;
    const pad = motionPad();
    return { width: d.width, height: d.height, padX: pad.x, padY: pad.y };
  });
  const fullBleedBounds = computed(() => {
    const element = el();
    if (element.anchor !== 'fill') return undefined;
    return fullBleedRenderBounds(element.role, props.stageSize());
  });
  const centered = () => el().anchor === 'top-center' || el().anchor === 'bottom-center';

  const partsNode = (
    <Each of={el().parts} key={part => `${props.sceneId()}:${el().id}:${part.id}`}>
      {part => (
        <ScenePartView
          sceneId={props.sceneId}
          part={part}
          role={el().role}
          fit={el().fit}
          fullBleedBounds={fullBleedBounds}
          artBounds={artBounds}
          dark={props.dark}
          motionEnabled={props.motionEnabled}
          canAnimate={props.canAnimate}
          loading={props.loading}
          testID={`chat-ambient-part-${el().id}-${part().id}`}
        />
      )}
    </Each>
  );

  // Parent rig container ensures articulated child parts (e.g. whale tail/fin, telescope tube,
  // wind-chime paper strip) always inherit the exact same parent motion and never detach.
  const riggedContent = () => {
    const rig = el().rigMotion;
    if (!rig) return partsNode;
    const art = artBounds();
    const origin =
      rig.transformOrigin && art
        ? remapChatAmbientTransformOrigin(rig.transformOrigin, art.width, art.height, art.padX, art.padY)
        : rig.transformOrigin;
    return (
      <View
        testID={`chat-ambient-rig-${el().id}`}
        accessible={false}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          pointerEvents: 'none',
          ...(origin ? { transformOrigin: origin } : {}),
          ...(props.motionEnabled() ? rigMotion.style : {}),
        }}
      >
        {partsNode}
      </View>
    );
  };

  if (centered()) {
    const d = dims();
    const pad = motionPad();
    return (
      <View
        testID={`chat-ambient-el-${el().id}`}
        accessible={false}
        style={{
          ...buildElementPositionStyle(el().anchor, el().x, el().y, props.stageSize(), d?.width, d?.height, pad.x, pad.y),
          opacity: props.roleOpacity(el().role),
          ...props.opacityTransition(),
        }}
      >
        <View
          accessible={false}
          style={{
            width: d ? d.width + pad.x * 2 : undefined,
            height: '100%',
            position: 'relative',
            pointerEvents: 'none',
          }}
        >
          {riggedContent()}
        </View>
      </View>
    );
  }

  return (
    <View
      testID={`chat-ambient-el-${el().id}`}
      accessible={false}
      style={{
        ...buildElementPositionStyle(
          el().anchor,
          el().x,
          el().y,
          props.stageSize(),
          dims()?.width,
          dims()?.height,
          motionPad().x,
          motionPad().y,
        ),
        opacity: props.roleOpacity(el().role),
        ...props.opacityTransition(),
      }}
    >
      {riggedContent()}
    </View>
  );
}

/**
 * Curated full-viewport resizable Perler-bead ambient backdrop for Yuri conversation
 * surfaces (Desktop, iPad/Tablet, and iPhone/Android Mobile).
 *
 * - Offers 6 genuinely distinct exhibition scenes (`whale-deep`, `mist-peaks`,
 *   `bamboo-grove`, `desk-figurine`, `arcane-magic`, `wind-chime`).
 * - Uses parent-child `rigMotion` hierarchy so articulated parts move together
 *   seamlessly without detaching, and keeps lighting strictly restrained.
 * - Mobile & tablet adaptation:
 *   - Full-bleed atmospheric washes (`anchor: 'fill'`) bleed edge-to-edge behind
 *     translucent status bars.
 *   - Anchored Perler artworks render inside a safe-area stage that clears mobile
 *     navigation headers, notches/Dynamic Island, Home Indicators, and composers.
 *   - Layout density adapts dynamically by container width (`< 600pt` compact phone
 *     pruning + softer opacity; `>= 600pt` full iPad/desktop composition) and locks
 *     vertical height during soft-keyboard open/close so artworks never jump.
 *   - Zero blur/shadow/shader surface cost on Android (`android-surface-cost.test.ts`).
 * - Deterministically assigned per `sessionID` (or non-repeating random on drafts).
 * - Automatically yields whenever a theme or GUI plugin registers `window.backdrop`
 *   or `workspace.backdrop` (e.g. seasonal skins).
 */
function modelHintKey(hint: ChatAmbientModelHint | undefined): string {
  const provider = hint?.providerID?.trim() ?? '';
  const model = hint?.modelID?.trim() ?? '';
  return provider || model ? `${provider}\0${model}` : '';
}

export function ChatAmbientBackdrop(props: {
  /** Stable session identifier for deterministic per-session assignment across the 6 scenes. */
  sessionKey?: () => string | undefined;
  /** Optional active model hint used for gentle thematic backdrop scoring (drafts & initial session fallback; never changes mid-conversation). */
  modelHint?: () => ChatAmbientModelHint | undefined;
  /** Notifies draft hosts of the active scene so they can bind it to a newly created session. */
  onSceneChange?: (id: ChatAmbientBackdropId) => void;
  /** Whether the conversation is currently generating/loading/sending. */
  loading?: () => boolean;
  /** Whether this conversation view is currently foregrounded and visible. */
  active?: () => boolean;
  /** Optional visibility signal on draft hosts to rotate to a fresh scene on false -> true transitions. */
  rotateActive?: () => boolean;
  /** Slightly softer presence on draft/welcome surfaces so centered greeting artwork breathes freely. */
  variant?: 'chat' | 'welcome';
  testID?: string;
}) {
  const active = props.active ?? (() => true);
  const loading = props.loading ?? (() => false);
  const variant = props.variant ?? 'chat';
  const picked = signal<ChatAmbientBackdropId>(
    pickChatAmbientBackdropId(undefined, untracked(() => props.modelHint?.())),
  );
  const layoutSize = signal<Readonly<{ width: number; height: number }> | null>(null);
  const resolvedFallbackByKey = new Map<string, ChatAmbientBackdropId>();

  if (props.rotateActive && !props.sessionKey) {
    let wasActive = untracked(props.rotateActive);
    effect(() => {
      const next = props.rotateActive!();
      if (next && !wasActive) {
        untracked(() => picked.set(pickChatAmbientBackdropId(undefined, props.modelHint?.())));
      }
      wasActive = next;
    });
  }

  if (!props.sessionKey && props.modelHint) {
    let lastModelKey = modelHintKey(untracked(() => props.modelHint?.()));
    effect(() => {
      const hint = props.modelHint!();
      const nextKey = modelHintKey(hint);
      if (!nextKey || nextKey === lastModelKey) return;
      lastModelKey = nextKey;
      if (untracked(loading)) return;
      const currentScene = untracked(picked);
      if (!shouldRealignChatAmbientBackdropForModel(currentScene, hint)) return;
      untracked(() => picked.set(pickChatAmbientBackdropId(undefined, hint)));
    });
  }

  const touchOs = isTouchSurface();
  if (touchOs) {
    void loadChatAmbientBackdropPreference();
  }
  void loadChatAmbientBackdropSessions();

  const backdropEnabled = computed(() => {
    if (platform?.desktop) {
      const desktop = nativeAppearance.desktop?.();
      if (!desktop) return true;
      const cur = desktop.current();
      if (!cur) return false;
      return cur.chatAmbientBackdropEnabled !== false;
    }
    return chatAmbientBackdropLoaded() && chatAmbientBackdropEnabled();
  });

  const visible = computed(() => backdropEnabled() && !replacesChatAmbientBackdrop());

  const presetId = computed<ChatAmbientBackdropId>(() => {
    const key = props.sessionKey?.();
    if (key) {
      const bound = peekBoundChatAmbientBackdropSession(key);
      if (bound) return bound;
      const locked = resolvedFallbackByKey.get(key);
      if (locked) return locked;
      const scene = resolveChatAmbientBackdropSession(
        key,
        untracked(() => props.modelHint?.()),
      );
      resolvedFallbackByKey.set(key, scene);
      return scene;
    }
    return picked();
  });

  if (props.onSceneChange) {
    effect(() => {
      props.onSceneChange?.(presetId());
    });
  }

  const profile = computed(() => CHAT_AMBIENT_BACKDROP_PROFILES[presetId()]);
  const dark = computed(resolveDarkScheme);
  const viewport = computed(() => layoutSize() ?? fallbackViewport());
  const compact = computed(() => viewport().width < COMPACT_LAYOUT_BREAKPOINT);

  // Mobile/tablet safe stage insets clear transparent nav headers & bottom composers
  // while full-bleed (`anchor === 'fill'`) atmospheric washes still extend edge-to-edge.
  const stageInsets = computed(() => {
    if (!touchOs) return { top: 0, bottom: 0, left: 0, right: 0 };
    const safe = readSafeInsets();
    const isPhone = compact();
    return {
      top: safe.top + (isPhone ? 44 : 20),
      bottom: safe.bottom + (isPhone ? 52 : 20),
      left: safe.left,
      right: safe.right,
    };
  });

  const stageSize = computed(() => {
    const vp = viewport();
    const ins = stageInsets();
    return {
      width: Math.max(280, vp.width - ins.left - ins.right),
      height: Math.max(320, vp.height - ins.top - ins.bottom),
    };
  });

  const presentation = computed(() =>
    resolveChatAmbientBackdropPresentation({
      dark: dark(),
      loading: loading(),
      mobile: compact(),
      variant,
      reducedMotion: reduceMotion(),
    }),
  );

  const motionEnabled = computed(() => visible() && presentation().animate);

  const canAnimate = computed(
    () =>
      motionEnabled() &&
      active() &&
      lifecycle() !== 'background',
  );

  const opacityTransition = (): ViewStyle => {
    const ms = presentation().opacityTransitionMs;
    if (ms <= 0) return {};
    return {
      transitionProperty: 'opacity',
      transitionDuration: `${ms}ms` as `${number}ms`,
      transitionTimingFunction: 'ease-in-out',
    };
  };

  const roleOpacity = (role: ChatAmbientElementRole): number => {
    const p = presentation();
    if (role === 'light') return p.lightOpacity;
    if (role === 'glint') return p.glintOpacity;
    if (role === 'hero') return p.heroOpacity;
    return p.secondaryOpacity;
  };

  const visibleElements = computed(() =>
    compact() ? profile().elements.filter(el => el.mobileVisible) : profile().elements,
  );
  const fullBleedElements = computed(() => visibleElements().filter(el => el.anchor === 'fill'));
  const stagedElements = computed(() => visibleElements().filter(el => el.anchor !== 'fill'));

  return (
    <If when={visible()}>
      <View
        testID={props.testID ?? 'chat-ambient-backdrop'}
        accessible={false}
        accessibilityElementsHidden
        onLayout={e => {
          const nextW = Math.round(e.bounds.size.width);
          const nextH = Math.round(e.bounds.size.height);
          if (nextW <= 0 || nextH <= 0) return;
          const prev = untracked(layoutSize);
          // On iOS/Android, soft keyboard show/hide shrinks height temporarily; keep max height for same width.
          const stableH = touchOs && prev && prev.width === nextW ? Math.max(prev.height, nextH) : nextH;
          if (!prev || Math.abs(prev.width - nextW) > 12 || Math.abs(prev.height - stableH) > 12) {
            layoutSize.set({ width: nextW, height: stableH });
          }
        }}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          overflow: 'hidden',
          pointerEvents: 'none',
        }}
      >
        <Each of={fullBleedElements()} key={el => `${presetId()}:${el.id}`}>
          {element => (
            <SceneElementView
              sceneId={presetId}
              element={element}
              stageSize={viewport}
              compact={compact}
              dark={dark}
              motionEnabled={motionEnabled}
              canAnimate={canAnimate}
              loading={loading}
              roleOpacity={roleOpacity}
              opacityTransition={opacityTransition}
            />
          )}
        </Each>
        <View
          testID="chat-ambient-safe-stage"
          accessible={false}
          style={{
            position: 'absolute',
            top: stageInsets().top,
            bottom: stageInsets().bottom,
            left: stageInsets().left,
            right: stageInsets().right,
            pointerEvents: 'none',
          }}
        >
          <Each of={stagedElements()} key={el => `${presetId()}:${el.id}`}>
            {element => (
              <SceneElementView
                sceneId={presetId}
                element={element}
                stageSize={stageSize}
                compact={compact}
                dark={dark}
                motionEnabled={motionEnabled}
                canAnimate={canAnimate}
                loading={loading}
                roleOpacity={roleOpacity}
                opacityTransition={opacityTransition}
              />
            )}
          </Each>
        </View>
      </View>
    </If>
  );
}
