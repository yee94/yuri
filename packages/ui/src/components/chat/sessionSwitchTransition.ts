import React from 'react';
import { useIsomorphicLayoutEffect } from '@reactuses/core';

/**
 * Crisp, zero-latency session switch entrance motion.
 *
 * Uses Web Animations API with `fill: 'none'` so no residual `transform` stays
 * on chat containers after the 150ms settle — preserving `position: fixed` and
 * `position: sticky` containing blocks inside the transcript and composer.
 */
export const SESSION_SWITCH_DURATION_MS = 180;
export const SESSION_SWITCH_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
export const SESSION_SWITCH_OFFSET_PX = 10;

export const SESSION_HYDRATING_DURATION_MS = 120;

export const SESSION_HEADER_TITLE_DURATION_MS = 160;
export const SESSION_HEADER_TITLE_OFFSET_PX = 5;

type SessionTransitionVariant = 'content' | 'hydrating' | 'header-title';

type SessionTransitionState = Readonly<{
    activeViewKey: string | null;
    token: number;
}>;

export const createSessionTransitionState = (
    initialViewKey: string | null,
    initialToken = 0,
): SessionTransitionState => ({
    activeViewKey: initialViewKey,
    token: initialToken,
});

export const advanceSessionTransitionState = (
    current: SessionTransitionState,
    nextViewKey: string | null,
): SessionTransitionState => {
    // Transient materialization placeholder frames pass `null`; retain the
    // previous active key so the incoming materialized session still compares
    // against what was previously shown.
    if (nextViewKey === null) {
        return current;
    }
    if (current.activeViewKey === null) {
        return { activeViewKey: nextViewKey, token: current.token };
    }
    if (current.activeViewKey === nextViewKey) {
        return current;
    }
    return {
        activeViewKey: nextViewKey,
        token: current.token + 1,
    };
};

const prefersReducedMotion = (): boolean => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        return false;
    }
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
};

const getTransitionMotionSpec = (
    variant: SessionTransitionVariant,
): { keyframes: Keyframe[]; options: KeyframeAnimationOptions } => {
    if (variant === 'hydrating') {
        return {
            keyframes: [{ opacity: 0 }, { opacity: 1 }],
            options: {
                duration: SESSION_HYDRATING_DURATION_MS,
                easing: SESSION_SWITCH_EASING,
                fill: 'none',
            },
        };
    }

    if (variant === 'header-title') {
        return {
            keyframes: [
                { opacity: 0, transform: `translate3d(0, ${SESSION_HEADER_TITLE_OFFSET_PX}px, 0)` },
                { opacity: 1, transform: 'translate3d(0, 0, 0)' },
            ],
            options: {
                duration: SESSION_HEADER_TITLE_DURATION_MS,
                easing: SESSION_SWITCH_EASING,
                fill: 'none',
            },
        };
    }

    return {
        keyframes: [
            { opacity: 0, transform: `translate3d(0, ${SESSION_SWITCH_OFFSET_PX}px, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
        ],
        options: {
            duration: SESSION_SWITCH_DURATION_MS,
            easing: SESSION_SWITCH_EASING,
            fill: 'none',
        },
    };
};

const runSessionSwitchAnimation = (
    element: HTMLElement | null,
    variant: SessionTransitionVariant = 'content',
): Animation | null => {
    if (!element || prefersReducedMotion() || typeof element.animate !== 'function') {
        return null;
    }
    const { keyframes, options } = getTransitionMotionSpec(variant);
    return element.animate(keyframes, options);
};

const cancelAnimationSafely = (animation: Animation | null) => {
    if (!animation) return;
    try {
        animation.cancel();
    } catch {
        // Ignore already-cancelled or synthetic animation stubs.
    }
};

type UseSessionContentTransitionArgs = {
    active: boolean;
    transitionToken?: number;
    hydrating: boolean;
    expandedInput: boolean;
};

/**
 * Drives the entrance motion for a chat session's primary content surface.
 *
 * - Runs synchronously in layout phase (before paint) so there is no full-opacity flash.
 * - Consumes each `transitionToken` once for real content so in-place transitions
 *   (e.g., draft promotion after first send, sending messages in an empty session)
 *   never replay the switch animation.
 * - Hydrating skeleton fades softly without consuming the content token, allowing
 *   the transcript to enter crisply once messages arrive.
 */
export const useSessionContentTransition = ({
    active,
    transitionToken = 0,
    hydrating,
    expandedInput,
}: UseSessionContentTransitionArgs) => {
    const contentTransitionRef = React.useRef<HTMLDivElement | null>(null);
    const hydratingTransitionRef = React.useRef<HTMLDivElement | null>(null);
    const consumedContentTokenRef = React.useRef(0);
    const consumedHydratingTokenRef = React.useRef(0);
    const activeAnimationRef = React.useRef<Animation | null>(null);

    useIsomorphicLayoutEffect(() => {
        if (!active || expandedInput || transitionToken <= 0) {
            return;
        }

        if (hydrating) {
            if (consumedHydratingTokenRef.current === transitionToken) {
                return;
            }
            const target = hydratingTransitionRef.current;
            if (!target) {
                return;
            }
            consumedHydratingTokenRef.current = transitionToken;
            cancelAnimationSafely(activeAnimationRef.current);
            const animation = runSessionSwitchAnimation(target, 'hydrating');
            activeAnimationRef.current = animation;
            return () => {
                cancelAnimationSafely(animation);
                if (activeAnimationRef.current === animation) {
                    activeAnimationRef.current = null;
                }
            };
        }

        if (consumedContentTokenRef.current === transitionToken) {
            return;
        }
        const target = contentTransitionRef.current;
        if (!target) {
            return;
        }
        consumedContentTokenRef.current = transitionToken;
        cancelAnimationSafely(activeAnimationRef.current);
        const animation = runSessionSwitchAnimation(target, 'content');
        activeAnimationRef.current = animation;
        return () => {
            cancelAnimationSafely(animation);
            if (activeAnimationRef.current === animation) {
                activeAnimationRef.current = null;
            }
        };
    }, [active, expandedInput, hydrating, transitionToken]);

    return {
        contentTransitionRef,
        hydratingTransitionRef,
    };
};

/**
 * Animates a header session title element only when the selected session identity
 * changes (not on initial mount and not on in-place title renames).
 */
export const useSessionHeaderTitleTransition = (identityKey: string | null) => {
    const titleRef = React.useRef<HTMLSpanElement | null>(null);
    const previousIdentityKeyRef = React.useRef<string | null | undefined>(undefined);
    const activeAnimationRef = React.useRef<Animation | null>(null);

    useIsomorphicLayoutEffect(() => {
        const previousKey = previousIdentityKeyRef.current;
        previousIdentityKeyRef.current = identityKey;
        if (previousKey === undefined || previousKey === identityKey) {
            return;
        }
        cancelAnimationSafely(activeAnimationRef.current);
        const animation = runSessionSwitchAnimation(titleRef.current, 'header-title');
        activeAnimationRef.current = animation;
        return () => {
            cancelAnimationSafely(animation);
            if (activeAnimationRef.current === animation) {
                activeAnimationRef.current = null;
            }
        };
    }, [identityKey]);

    return titleRef;
};
