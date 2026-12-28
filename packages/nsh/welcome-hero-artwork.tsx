import {
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
  lifecycle,
  platform,
  reduceMotion,
  signal,
  untracked,
  View,
  type ViewStyle,
} from 'nsh';
import {
  buildWelcomeGreetingArtworkUri,
  buildWelcomeGreetingSparkleUri,
  pickWelcomeGreetingArtworkId,
  WELCOME_GREETING_ARTWORK_SIZE,
  WELCOME_GREETING_MOTION_PROFILES,
  welcomeGreetingSeedFromKey,
  type WelcomeGreetingArtworkId,
  type WelcomeGreetingArtworkPalette,
} from '../ui/src/lib/welcomeGreetingArtwork';
import { colorScheme, token } from './appearance-colors';
import { DesktopChromeSlot, hasActiveChromeSlot } from './desktop-chrome-slot';
import { desktopPalette } from './desktop-theme';

const DEFAULT_MOBILE_WIDTH = 140;
const DEFAULT_MOBILE_HEIGHT = 102;
const DEFAULT_DESKTOP_WIDTH = 126;
const DEFAULT_DESKTOP_HEIGHT = 92;
const DEFAULT_OPACITY = 0.88;
// Symmetric motion bleed keeps entrance/float/tilt transforms inside Android ViewGroup
// and HWUI alpha-layer bounds while leaving the component's outer layout box unchanged.
const WELCOME_MOTION_BLEED = 10;

function resolveWelcomeGreetingPalette(): WelcomeGreetingArtworkPalette {
  if (platform.desktop) {
    const p = desktopPalette();
    return {
      dark: p.dark,
      foreground: p.foreground,
      mutedForeground: p.mutedForeground,
      card: p.card,
    };
  }
  return {
    dark: colorScheme() === 'dark',
    foreground: String(token('foreground')),
    mutedForeground: String(token('muted-foreground')),
    card: String(token('card')),
  };
}

/**
 * Welcome hero artwork shared across NSH Mobile and Desktop new/empty chat surfaces.
 *
 * - When the active theme or a GUI plugin defines a `welcome.hero` chrome slot
 *   (e.g. seasonal skins), delegates to `DesktopChromeSlot` unchanged.
 * - Otherwise renders one of Yuri's understated geometric line-art greeting SVGs
 *   with subtle GPU-composited entrance, gentle float/wave, and star twinkle motion
 *   (respecting `reduceMotion()`, app `lifecycle()`, and `active()` visibility).
 */
export function WelcomeHeroArtwork(props: {
  active?: () => boolean;
  /** Optional visibility signal for long-lived hosts (e.g. desktop draft) to pick a fresh greeting on false -> true transitions. */
  rotateActive?: () => boolean;
  /** Optional stable key (e.g. existing empty session ID) for deterministic per-session selection. */
  seedKey?: () => string | undefined;
  lazy?: boolean;
  width?: number;
  height?: number;
  opacity?: number;
  testID?: string;
  style?: ViewStyle;
}) {
  const active = props.active ?? (() => true);
  const picked = signal<WelcomeGreetingArtworkId>(pickWelcomeGreetingArtworkId());

  if (props.rotateActive && !props.seedKey) {
    let wasActive = untracked(props.rotateActive);
    effect(() => {
      const next = props.rotateActive!();
      if (next && !wasActive) {
        untracked(() => picked.set(pickWelcomeGreetingArtworkId()));
      }
      wasActive = next;
    });
  }

  const artworkId = computed<WelcomeGreetingArtworkId>(() => {
    const key = props.seedKey?.();
    if (key) return pickWelcomeGreetingArtworkId(welcomeGreetingSeedFromKey(key));
    return picked();
  });

  const palette = computed(resolveWelcomeGreetingPalette);
  const src = computed(() => buildWelcomeGreetingArtworkUri(artworkId(), palette()));
  const sparkleSrc = computed(() => buildWelcomeGreetingSparkleUri(palette().foreground));
  const motionProfile = computed(() => WELCOME_GREETING_MOTION_PROFILES[artworkId()]);

  const width = () =>
    props.width ?? (platform.desktop ? DEFAULT_DESKTOP_WIDTH : DEFAULT_MOBILE_WIDTH);
  const height = () =>
    props.height ?? (platform.desktop ? DEFAULT_DESKTOP_HEIGHT : DEFAULT_MOBILE_HEIGHT);
  const baseOpacity = () => props.opacity ?? DEFAULT_OPACITY;

  const motionEnabled = computed(
    () => !hasActiveChromeSlot('welcome.hero') && !reduceMotion(),
  );
  const canAnimate = computed(
    () =>
      motionEnabled() &&
      active() &&
      lifecycle() !== 'background',
  );

  const entranceMotion = createMotion(
    untracked(reduceMotion)
      ? undefined
      : {
          enter: {
            keyframes: [
              { opacity: 0, translateY: 6, scale: 0.97 },
              { opacity: 1, translateY: 0, scale: 1 },
            ],
            duration: 320,
            easing: 'easeOut',
          },
        },
  );
  const floatMotion = createMotion();
  const twinkleMotion = createMotion({ initial: { opacity: 0 } });

  let previousArtworkId = untracked(artworkId);
  let runningArtworkId: WelcomeGreetingArtworkId | null = null;
  let hasStarted = false;

  effect(() => {
    const id = artworkId();
    const enabled = motionEnabled();
    if (!enabled) {
      runningArtworkId = null;
      if (hasStarted) {
        hasStarted = false;
        floatMotion.stop();
        floatMotion.reset?.();
        twinkleMotion.stop();
        twinkleMotion.reset?.();
      }
      return;
    }
    if (!canAnimate()) {
      if (runningArtworkId !== null) {
        runningArtworkId = null;
        floatMotion.stop();
        twinkleMotion.stop();
      }
      return;
    }

    if (id !== previousArtworkId) {
      previousArtworkId = id;
      entranceMotion.stop();
      void entranceMotion.play(
        {
          keyframes: [
            { opacity: 0, translateY: 6, scale: 0.97 },
            { opacity: 1, translateY: 0, scale: 1 },
          ],
        },
        { duration: 300, easing: 'easeOut' },
      );
    }

    if (runningArtworkId === id) return;
    runningArtworkId = id;
    hasStarted = true;

    const profile = WELCOME_GREETING_MOTION_PROFILES[id];

    floatMotion.stop();
    void floatMotion.play(
      { keyframes: [...profile.keyframes] },
      { duration: profile.duration, easing: 'easeInOut', iterations: 'infinite', frameRate: 24 },
    );

    twinkleMotion.stop();
    void twinkleMotion.play(
      {
        keyframes: [
          { opacity: 0.08, scale: 0.72 },
          { opacity: 0.72, scale: 1.12 },
          { opacity: 0.08, scale: 0.72 },
        ],
      },
      { duration: 3400, easing: 'easeInOut', iterations: 'infinite', delay: 400, frameRate: 24 },
    );
  });

  cleanup(() => {
    runningArtworkId = null;
    hasStarted = false;
    entranceMotion.stop();
    floatMotion.stop();
    twinkleMotion.stop();
  });

  const twinkleStyle = (): ViewStyle => {
    const { cx, cy, r } = motionProfile().twinkle;
    const scaleX = width() / WELCOME_GREETING_ARTWORK_SIZE.width;
    const scaleY = height() / WELCOME_GREETING_ARTWORK_SIZE.height;
    const size = Math.max(10, Math.round(r * 2.6 * scaleX));
    return {
      position: 'absolute',
      left: WELCOME_MOTION_BLEED + Math.round(cx * scaleX - size / 2),
      top: WELCOME_MOTION_BLEED + Math.round(cy * scaleY - size / 2),
      width: size,
      height: size,
      pointerEvents: 'none',
      ...twinkleMotion.style,
    };
  };

  return (
    <If
      when={hasActiveChromeSlot('welcome.hero')}
      else={() => (
        <View
          accessible={false}
          style={{
            width: width(),
            height: height(),
            position: 'relative',
            pointerEvents: 'none',
            ...props.style,
          }}
        >
          <View
            accessible={false}
            style={{
              position: 'absolute',
              left: -WELCOME_MOTION_BLEED,
              top: -WELCOME_MOTION_BLEED,
              width: width() + WELCOME_MOTION_BLEED * 2,
              height: height() + WELCOME_MOTION_BLEED * 2,
              opacity: baseOpacity(),
              pointerEvents: 'none',
            }}
          >
            <View
              accessible={false}
              style={{
                width: '100%',
                height: '100%',
                position: 'relative',
                pointerEvents: 'none',
                ...(motionEnabled() ? entranceMotion.style : {}),
              }}
            >
              <View
                accessible={false}
                style={{
                  width: '100%',
                  height: '100%',
                  position: 'relative',
                  pointerEvents: 'none',
                  ...(motionEnabled() ? floatMotion.style : {}),
                }}
              >
                <Image
                  testID={props.testID ?? 'welcome-hero-default-artwork'}
                  accessible={false}
                  fadeDuration={0}
                  src={src()}
                  style={{
                    position: 'absolute',
                    left: WELCOME_MOTION_BLEED,
                    top: WELCOME_MOTION_BLEED,
                    width: width(),
                    height: height(),
                    pointerEvents: 'none',
                  }}
                />
                <If when={motionEnabled()}>
                  <View accessible={false} style={twinkleStyle()}>
                    <Image
                      testID="welcome-hero-default-sparkle"
                      accessible={false}
                      fadeDuration={0}
                      src={sparkleSrc()}
                      style={{ width: '100%', height: '100%', pointerEvents: 'none' }}
                    />
                  </View>
                </If>
              </View>
            </View>
          </View>
        </View>
      )}
    >
      <DesktopChromeSlot
        slot="welcome.hero"
        active={props.active}
        lazy={props.lazy}
        containerStyle={{ position: 'relative' }}
      />
    </If>
  );
}
