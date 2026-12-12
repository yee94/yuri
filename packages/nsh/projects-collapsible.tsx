import { batch, cleanup, effect, reduceMotion, signal, untracked, View, type JSX, type LayoutAnimationAnimation, type ViewRef, type ViewStyle } from 'nsh';
import { createTimeout } from './kit';

export const PROJECTS_COLLAPSE_SPRING = { type: 'spring' as const, stiffness: 420, damping: 36, mass: 1 };
export const PROJECTS_COLLAPSE_SETTLE_MS = 320;
const CLOSE_MS = 160;
const CLOSE_TRANSITION: LayoutAnimationAnimation = { type: 'bezier', duration: CLOSE_MS, bezier: [0.22, 1, 0.36, 1] };

export function projectChevronStyle(expanded: boolean, animate = true): ViewStyle {
  return {
    transform: [{ rotate: expanded ? '0deg' : '-90deg' }],
    ...(animate && !reduceMotion() ? {
      transitionProperty: 'transform',
      transitionTimingFunction: 'spring(420, 36)',
    } : {}),
  };
}

/**
 * Native accordion body for project/pinned cards.
 * Only user-initiated toggles (`animateToken` increments) animate the body layout;
 * async persistence restores, host switches, and reduced motion commit immediately.
 */
export function ProjectsCollapsible(props: {
  expanded: () => boolean;
  animateToken?: () => number;
  radius?: number;
  style?: () => ViewStyle | undefined;
  children: () => JSX.Element;
}) {
  const initial = untracked(props.expanded);
  const open = signal(initial);
  const mounted = signal(initial);
  const animating = signal(false);
  const settleTimer = createTimeout();
  let slot: ViewRef | null = null;
  let lastToken = untracked(() => props.animateToken?.() ?? 0);

  effect(() => {
    const next = props.expanded();
    const token = props.animateToken?.() ?? 0;
    const userTriggered = token !== lastToken;
    lastToken = token;
    if (next === untracked(open)) return;

    untracked(() => {
      settleTimer.clear();
      const shouldAnimate = userTriggered && !reduceMotion();
      if (!shouldAnimate) {
        batch(() => {
          open.set(next);
          mounted.set(next);
          animating.set(false);
        });
        return;
      }

      // Close independently of the header press and chevron springs.
      slot?.animateLayout(next ? PROJECTS_COLLAPSE_SPRING : CLOSE_TRANSITION);
      if (next) {
        batch(() => {
          mounted.set(true);
          open.set(true);
          animating.set(true);
        });
        settleTimer.schedule(() => animating.set(false), PROJECTS_COLLAPSE_SETTLE_MS);
      } else {
        batch(() => {
          open.set(false);
          animating.set(true);
        });
        settleTimer.schedule(() => {
          batch(() => {
            animating.set(false);
            if (!untracked(open)) mounted.set(false);
          });
        }, CLOSE_MS);
      }
    });
  });

  cleanup(() => {
    settleTimer.clear();
    slot = null;
  });

  return <View
    ref={node => { slot = node; }}
    accessibilityElementsHidden={!open()}
    style={{
      height: open() ? undefined : 0,
      overflow: !open() || animating() ? 'hidden' : undefined,
      pointerEvents: open() ? 'auto' : 'none',
      ...(props.radius !== undefined && (!open() || animating()) ? { borderBottomLeftRadius: props.radius, borderBottomRightRadius: props.radius } : {}),
    }}
  >
    <If when={mounted()}>
      <View
        style={{
          flexShrink: 0,
          opacity: open() ? 1 : 0,
          ...(reduceMotion() ? {} : {
            transitionProperty: 'opacity',
            transitionDuration: open() ? 160 : 90,
            transitionTimingFunction: 'ease-out',
          }),
          ...props.style?.(),
        }}
      >
        {props.children()}
      </View>
    </If>
  </View>;
}
