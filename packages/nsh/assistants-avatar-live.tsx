import { batch, cleanup, computed, effect, Image, lifecycle, platform, reduceMotion, signal, untracked, View, type ViewRef } from 'nsh';
import { assistantAvatarSvg } from '../ui/src/lib/assistant-avatar/engine';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { nativeAssistantAvatarClock, type NativeAvatarLease } from './assistants-avatar-clock';
import { createInteractiveAssistantFrames, createNativeAssistantFrames, type InteractiveAvatarFrames } from './assistants-avatar-frame';
import { text, type Row } from './model';
import { app, epoch } from './state';

const maxStillAvatarUris = 64;
const stillAvatarUris = new Map<string, string>();

type DesktopAvatarPointerListener = (x: number, y: number, active: boolean) => void;
const desktopPointerListeners = new Set<DesktopAvatarPointerListener>();
const DESKTOP_POINTER_IDLE_MS = 1500;
const DESKTOP_GAZE_RETURN_MS = 400;
let desktopPointerX = 0;
let desktopPointerY = 0;
let desktopPointerActive = false;
let desktopPointerIdleTimer: ReturnType<typeof setTimeout> | undefined;

function cancelDesktopPointerIdleTimer() {
  if (desktopPointerIdleTimer !== undefined) {
    clearTimeout(desktopPointerIdleTimer);
    desktopPointerIdleTimer = undefined;
  }
}

/** Clears desktop pointer gaze state immediately (e.g. on mouse leave or view unmount) so avatars return to 0fps idle. */
export function clearDesktopAvatarPointer() {
  cancelDesktopPointerIdleTimer();
  if (!desktopPointerActive) return;
  desktopPointerActive = false;
  for (const listener of desktopPointerListeners) listener(0, 0, false);
}

/** Reports pointer coordinates in root-view ("page") space for desktop eye-gaze avatars.
 * Zero allocations and zero timers when no gaze avatars are subscribed; auto-clears after 1.5s idle.
 */
export function reportDesktopAvatarPointer(x: number, y: number) {
  if (desktopPointerListeners.size === 0 || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const moved = !desktopPointerActive || desktopPointerX !== x || desktopPointerY !== y;
  desktopPointerX = x;
  desktopPointerY = y;
  desktopPointerActive = true;
  cancelDesktopPointerIdleTimer();
  desktopPointerIdleTimer = setTimeout(() => {
    desktopPointerIdleTimer = undefined;
    clearDesktopAvatarPointer();
  }, DESKTOP_POINTER_IDLE_MS);
  if (!moved) return;
  for (const listener of desktopPointerListeners) listener(x, y, true);
}

function subscribeDesktopAvatarPointer(listener: DesktopAvatarPointerListener): () => void {
  desktopPointerListeners.add(listener);
  return () => {
    desktopPointerListeners.delete(listener);
    if (desktopPointerListeners.size === 0) {
      cancelDesktopPointerIdleTimer();
      desktopPointerActive = false;
    }
  };
}

function cachedStillAvatarUri(seed: string): string {
  const existing = stillAvatarUris.get(seed);
  if (existing) {
    stillAvatarUris.delete(seed);
    stillAvatarUris.set(seed, existing);
    return existing;
  }
  const uri = 'data:image/svg+xml,' + encodeURIComponent(assistantAvatarSvg(seed));
  stillAvatarUris.set(seed, uri);
  if (stillAvatarUris.size > maxStillAvatarUris) {
    const oldest = stillAvatarUris.keys().next().value;
    if (oldest !== undefined) stillAvatarUris.delete(oldest);
  }
  return uri;
}

/** Single-Image static avatar for historical transcript bubbles: avoids double-buffered live frames and LRU thrashing. */
export function StaticAssistantAvatar(props: { bot: Row; size?: number; testID?: string }) {
  const seed = () => text(props.bot.avatarSeed) || text(props.bot.id);
  const still = computed(() => cachedStillAvatarUri(seed()));
  const size = () => props.size ?? 44;
  return <Image testID={props.testID} src={still()} fadeDuration={0} accessible={false} style={{ width: size(), height: size() }} />;
}

export function AssistantAvatar(props: {
  bot: Row;
  size?: number;
  active?: boolean;
  paused?: boolean;
  greeting?: boolean;
  blinkOnMount?: boolean | 2;
  interactive?: boolean;
  followPointer?: boolean;
  hovered?: boolean;
  testID?: string;
}) {
  const captured = epoch();
  const isDesktop = platform?.desktop === true;
  const seed = () => text(props.bot.avatarSeed) || text(props.bot.id);
  const still = computed(() => cachedStillAvatarUri(seed()));
  const frame = signal('');
  const images = [signal(''), signal(untracked(still))] as const;
  const visible = signal<0 | 1>(1);
  let loading: 0 | 1 | undefined;
  let desired = '';
  let failed = '';
  const requestFrame = () => {
    if (loading !== undefined || desired === images[visible()]() || desired === failed) return;
    loading = visible() === 0 ? 1 : 0;
    images[loading].set(desired);
  };
  function decoded(slot: 0 | 1, success: boolean) {
    if (loading !== slot) return;
    batch(() => {
      if (success) visible.set(slot);
      else failed = images[slot]();
      loading = undefined;
      requestFrame();
    });
  }
  let lease: NativeAvatarLease | null = null, key = '', alive = true;
  const release = () => { lease?.release(); lease = null; };

  // Desktop-only interactive animation state (blinkOnMount, hover, followPointer).
  // Strictly gated behind `isDesktop` so mobile behavior & allocation cost remain unchanged.
  let interactiveFrames: InteractiveAvatarFrames | null = null;
  let interactiveFramesSeed = '';
  let interactiveTimer: ReturnType<typeof setInterval> | undefined;
  let interactivePrev = 0;
  let interactiveDeadline = 0;
  let interactiveOwnedFrame = false;
  let blinkStartTimer: ReturnType<typeof setTimeout> | undefined;
  let remainingBlinks = 0;
  let nextBlinkDelay: number | null = null;
  let lastBlinkKey = '';
  let gazeIdleTimer: ReturnType<typeof setTimeout> | undefined;
  let gazeEngaged = false;
  let unsubscribePointer: (() => void) | null = null;
  let avatarRef: ViewRef | null = null;
  let pageX = 0;
  let pageY = 0;
  let boxW = 0;
  let boxH = 0;
  let measuredAt = 0;
  let hasMeasure = false;
  let measuring = false;
  let prevHovered = false;

  const isBotWorking = () => props.bot.working === true || !!props.bot.activeContactTurn;
  const canRunDesktopInteractive = () =>
    isDesktop
    && alive
    && props.active === true
    && props.paused !== true
    && props.greeting !== true
    && !isBotWorking()
    && lifecycle() === 'active'
    && !reduceMotion()
    && resolveAssistantAvatar(seed()).animate
    && captured === epoch();

  function stopInteractiveLoop() {
    if (interactiveTimer !== undefined) {
      clearInterval(interactiveTimer);
      interactiveTimer = undefined;
    }
  }

  function clearInteractiveTimers() {
    stopInteractiveLoop();
    if (blinkStartTimer !== undefined) {
      clearTimeout(blinkStartTimer);
      blinkStartTimer = undefined;
    }
    if (gazeIdleTimer !== undefined) {
      clearTimeout(gazeIdleTimer);
      gazeIdleTimer = undefined;
    }
    remainingBlinks = 0;
    nextBlinkDelay = null;
    gazeEngaged = false;
  }

  function resetInteractive(clearFrame: boolean) {
    clearInteractiveTimers();
    interactiveFrames = null;
    interactiveFramesSeed = '';
    if (clearFrame && interactiveOwnedFrame) {
      interactiveOwnedFrame = false;
      frame.set('');
    } else if (!clearFrame) {
      interactiveOwnedFrame = false;
    }
  }

  function ensureInteractiveFrames(currentSeed: string): InteractiveAvatarFrames {
    if (!interactiveFrames || interactiveFramesSeed !== currentSeed) {
      interactiveFrames = createInteractiveAssistantFrames(currentSeed);
      interactiveFramesSeed = currentSeed;
    }
    return interactiveFrames;
  }

  function startInteractiveLoop(deadlineMs: number) {
    const now = performance.now();
    interactiveDeadline = Math.max(interactiveDeadline, now + deadlineMs);
    if (interactiveTimer !== undefined) return;
    interactivePrev = now;
    interactiveTimer = setInterval(() => {
      if (!interactiveFrames || !canRunDesktopInteractive()) {
        resetInteractive(props.greeting !== true && !isBotWorking());
        return;
      }
      const tickNow = performance.now();
      const dt = Math.min(0.1, Math.max(0, (tickNow - interactivePrev) / 1000));
      interactivePrev = tickNow;
      if (nextBlinkDelay !== null) {
        nextBlinkDelay -= dt;
        if (nextBlinkDelay <= 0) {
          interactiveFrames.blink();
          remainingBlinks--;
          nextBlinkDelay = remainingBlinks > 0 ? 0.55 : null;
        }
      }
      const sample = interactiveFrames.sample(dt);
      interactiveOwnedFrame = true;
      frame.set(sample.uri);
      const done = nextBlinkDelay === null && !sample.hovering && !sample.blinking && sample.settled;
      if (done || tickNow >= interactiveDeadline) {
        stopInteractiveLoop();
        if (!gazeEngaged) {
          interactiveFrames = null;
          interactiveFramesSeed = '';
          interactiveOwnedFrame = false;
          frame.set('');
        }
      }
    }, 1000 / 30);
  }

  function triggerHover() {
    if (!isDesktop || props.interactive === false || !canRunDesktopInteractive()) return;
    const frames = ensureInteractiveFrames(seed());
    frames.hover();
    startInteractiveLoop(1800);
  }

  function measureAvatar() {
    if (!alive || !avatarRef || measuring) return;
    measuring = true;
    void avatarRef.measure().then(result => {
      measuring = false;
      if (!alive || !result) return;
      pageX = result.pagePosition.x;
      pageY = result.pagePosition.y;
      boxW = result.bounds.size.width;
      boxH = result.bounds.size.height;
      measuredAt = performance.now();
      hasMeasure = true;
    }).catch(() => {
      measuring = false;
    });
  }

  function releaseGaze() {
    if (gazeIdleTimer !== undefined) {
      clearTimeout(gazeIdleTimer);
      gazeIdleTimer = undefined;
    }
    if (!gazeEngaged) return;
    gazeEngaged = false;
    if (!interactiveFrames || !canRunDesktopInteractive()) {
      resetInteractive(props.greeting !== true && !isBotWorking());
      return;
    }
    interactiveFrames.setGaze(null);
    startInteractiveLoop(1200);
  }

  function handleDesktopPointer(px: number, py: number, active: boolean) {
    if (!active) {
      releaseGaze();
      return;
    }
    if (!canRunDesktopInteractive() || props.followPointer !== true) return;
    const now = performance.now();
    if (!hasMeasure || now - measuredAt > 300) measureAvatar();
    if (!hasMeasure) return;
    const fallbackSize = props.size ?? 44;
    const width = boxW > 0 ? boxW : fallbackSize;
    const height = boxH > 0 ? boxH : fallbackSize;
    const size = Math.max(width, height);
    const reach = Math.max(size * 2.5, 160);
    const cx = pageX + width / 2;
    const cy = pageY + height / 2;
    const gx = Math.max(-1, Math.min(1, (px - cx) / reach));
    const gy = Math.max(-1, Math.min(1, -(py - cy) / reach));
    const frames = ensureInteractiveFrames(seed());
    frames.setGaze([gx, gy]);
    gazeEngaged = true;
    if (gazeIdleTimer !== undefined) clearTimeout(gazeIdleTimer);
    gazeIdleTimer = setTimeout(() => {
      gazeIdleTimer = undefined;
      releaseGaze();
    }, DESKTOP_GAZE_RETURN_MS);
    startInteractiveLoop(1800);
  }

  effect(() => {
    const identity = text(props.bot.id), value = seed(), connectionID = app.connection()?.id;
    const eligible = props.active === true && lifecycle() === 'active' && !reduceMotion() && resolveAssistantAvatar(value).animate && captured === epoch();
    const working = props.bot.working === true || !!props.bot.activeContactTurn;
    const paused = props.paused === true;
    const nextKey = JSON.stringify([captured, connectionID, identity, value]);
    untracked(() => {
      if (!eligible || key !== nextKey) { release(); frame.set(''); }
      key = nextKey;
      if (!eligible) return;
      if (lease) { lease.working(working); lease.pause(paused); }
      else if (working && !paused) lease = nativeAssistantAvatarClock.subscribe(JSON.stringify([captured, connectionID]), identity, value, sample => {
        if (!alive || captured !== epoch()) return;
        interactiveOwnedFrame = false;
        frame.set(sample.uri);
        if (sample.settled) release();
      });
    });
  });
  effect(() => {
    if (!props.greeting || lifecycle() !== 'active' || reduceMotion() || captured !== epoch()) return;
    const value = seed();
    if (!resolveAssistantAvatar(value).animate) return;
    const frames = createNativeAssistantFrames(value, 'idle');
    let previous = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      interactiveOwnedFrame = false;
      frame.set(frames.sample(Math.min(0.1, Math.max(0, (now - previous) / 1000))));
      previous = now;
    }, 1000 / 30);
    return () => { clearInterval(timer); frame.set(''); };
  });
  if (isDesktop) {
    effect(() => {
      const identity = text(props.bot.id);
      const value = seed();
      const working = props.bot.working === true || !!props.bot.activeContactTurn;
      const paused = props.paused === true;
      const greeting = props.greeting === true;
      const follow = props.followPointer === true;
      const blinkMode = props.blinkOnMount;
      const eligible = props.active === true && !paused && !greeting && !working
        && lifecycle() === 'active' && !reduceMotion() && resolveAssistantAvatar(value).animate && captured === epoch();
      untracked(() => {
        if (!eligible) {
          unsubscribePointer?.();
          unsubscribePointer = null;
          resetInteractive(!working && !greeting);
          return;
        }
        if (interactiveFrames && interactiveFramesSeed !== value) {
          resetInteractive(true);
        }
        if (follow && !unsubscribePointer) {
          unsubscribePointer = subscribeDesktopAvatarPointer(handleDesktopPointer);
          if (!hasMeasure) measureAvatar();
        } else if (!follow && unsubscribePointer) {
          unsubscribePointer();
          unsubscribePointer = null;
          releaseGaze();
        }
        if (blinkMode) {
          const blinkKey = `${identity}:${value}`;
          if (lastBlinkKey !== blinkKey) {
            lastBlinkKey = blinkKey;
            if (blinkStartTimer !== undefined) clearTimeout(blinkStartTimer);
            const count = blinkMode === 2 ? 2 : 1;
            blinkStartTimer = setTimeout(() => {
              blinkStartTimer = undefined;
              if (!canRunDesktopInteractive() || seed() !== value) return;
              const frames = ensureInteractiveFrames(value);
              frames.blink();
              remainingBlinks = count - 1;
              nextBlinkDelay = remainingBlinks > 0 ? 0.55 : null;
              startInteractiveLoop(count === 2 ? 2400 : 1800);
            }, 350);
          }
        }
      });
    });
    effect(() => {
      const hovered = props.hovered === true;
      untracked(() => {
        if (hovered && !prevHovered) triggerHover();
        prevHovered = hovered;
      });
    });
  }
  effect(() => {
    const uri = frame() || still();
    untracked(() => { desired = uri; requestFrame(); });
  });
  cleanup(() => {
    alive = false;
    release();
    unsubscribePointer?.();
    unsubscribePointer = null;
    resetInteractive(false);
  });
  return <View
    testID={props.testID}
    ref={isDesktop ? el => { avatarRef = el; } : undefined}
    onLayout={isDesktop ? event => {
      boxW = event.bounds.size.width;
      boxH = event.bounds.size.height;
      if (props.followPointer === true) measureAvatar();
    } : undefined}
    onMouseEnter={isDesktop ? () => triggerHover() : undefined}
    style={{ width: props.size ?? 44, height: props.size ?? 44 }}
  >
    <Image src={images[0]() || undefined} fadeDuration={0} onLoad={() => decoded(0, true)} onError={() => decoded(0, false)} accessible={false}
      class="absolute inset-0" style={{ opacity: visible() === 0 ? 1 : 0 }} />
    <Image src={images[1]() || undefined} fadeDuration={0} onLoad={() => decoded(1, true)} onError={() => decoded(1, false)} accessible={false}
      class="absolute inset-0" style={{ opacity: visible() === 1 ? 1 : 0 }} />
  </View>;
}
