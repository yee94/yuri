import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    SESSION_HEADER_TITLE_DURATION_MS,
    SESSION_HEADER_TITLE_OFFSET_PX,
    SESSION_HYDRATING_DURATION_MS,
    SESSION_SWITCH_DURATION_MS,
    SESSION_SWITCH_EASING,
    SESSION_SWITCH_OFFSET_PX,
    advanceSessionTransitionState,
    createSessionTransitionState,
    useSessionContentTransition,
    useSessionHeaderTitleTransition,
} from './sessionSwitchTransition';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type AnimateCall = {
    element: HTMLElement;
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null;
    options: number | KeyframeAnimationOptions | undefined;
    cancel: ReturnType<typeof vi.fn>;
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let animateCalls: AnimateCall[];
let originalAnimate: typeof HTMLElement.prototype.animate;
let originalMatchMedia: typeof window.matchMedia;
let reducedMotion = false;

beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    animateCalls = [];
    reducedMotion = false;

    originalAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = function mockAnimate(
        this: HTMLElement,
        keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
        options?: number | KeyframeAnimationOptions,
    ) {
        const cancel = vi.fn();
        animateCalls.push({ element: this, keyframes, options, cancel });
        return { cancel } as unknown as Animation;
    };

    originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn((query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
    })) as typeof window.matchMedia;
});

afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    HTMLElement.prototype.animate = originalAnimate;
    window.matchMedia = originalMatchMedia;
});

describe('sessionSwitchTransition state machine', () => {
    test('stays at token 0 on initial view and increments on distinct switches', () => {
        const initial = createSessionTransitionState('session-a');
        expect(initial).toEqual({ activeViewKey: 'session-a', token: 0 });
        expect(advanceSessionTransitionState(initial, 'session-a')).toBe(initial);

        const toB = advanceSessionTransitionState(initial, 'session-b');
        expect(toB).toEqual({ activeViewKey: 'session-b', token: 1 });

        const backToA = advanceSessionTransitionState(toB, 'session-a');
        expect(backToA).toEqual({ activeViewKey: 'session-a', token: 2 });
    });

    test('preserves previous view across transient materializing placeholder frames', () => {
        const initial = createSessionTransitionState('session-a');
        const placeholder = advanceSessionTransitionState(initial, null);
        expect(placeholder).toBe(initial);

        const toC = advanceSessionTransitionState(placeholder, 'session-c');
        expect(toC).toEqual({ activeViewKey: 'session-c', token: 1 });

        // Returning to the same view after a cancelled placeholder frame does not replay.
        const cancelledToA = advanceSessionTransitionState(placeholder, 'session-a');
        expect(cancelledToA).toBe(initial);
    });

    test('preserves initialToken when mounting after a cross-surface switch', () => {
        const crossSurface = createSessionTransitionState('remote-session-1', 3);
        expect(crossSurface).toEqual({ activeViewKey: 'remote-session-1', token: 3 });
        expect(advanceSessionTransitionState(crossSurface, 'remote-session-1')).toBe(crossSurface);
        expect(advanceSessionTransitionState(crossSurface, 'remote-session-2')).toEqual({
            activeViewKey: 'remote-session-2',
            token: 4,
        });
    });
});

const ContentHarness: React.FC<{
    active?: boolean;
    transitionToken: number;
    hydrating?: boolean;
    expandedInput?: boolean;
    branch?: 'draft' | 'transcript' | 'empty';
}> = ({
    active = true,
    transitionToken,
    hydrating = false,
    expandedInput = false,
    branch = 'transcript',
}) => {
    const { contentTransitionRef, hydratingTransitionRef } = useSessionContentTransition({
        active,
        transitionToken,
        hydrating,
        expandedInput,
    });
    if (hydrating) {
        return <div ref={hydratingTransitionRef} data-testid="hydrating" />;
    }
    return <div ref={contentTransitionRef} data-testid={branch} />;
};

describe('useSessionContentTransition', () => {
    test('does not animate initial mount when transitionToken is 0', async () => {
        await act(async () => {
            root.render(<ContentHarness transitionToken={0} />);
        });
        expect(animateCalls).toHaveLength(0);
    });

    test('plays a crisp fill:none entrance on session switch and never replays for the same token', async () => {
        await act(async () => {
            root.render(<ContentHarness transitionToken={1} branch="draft" />);
        });
        expect(animateCalls).toHaveLength(1);
        expect(animateCalls[0]?.element.dataset.testid).toBe('draft');
        expect(animateCalls[0]?.keyframes).toEqual([
            { opacity: 0, transform: `translate3d(0, ${SESSION_SWITCH_OFFSET_PX}px, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
        ]);
        expect(animateCalls[0]?.options).toEqual({
            duration: SESSION_SWITCH_DURATION_MS,
            easing: SESSION_SWITCH_EASING,
            fill: 'none',
        });

        // In-place draft promotion keeps the same transitionToken and must not replay.
        await act(async () => {
            root.render(<ContentHarness transitionToken={1} branch="transcript" />);
        });
        expect(animateCalls).toHaveLength(1);
    });

    test('fades hydrating skeleton softly and still plays content entrance when transcript lands', async () => {
        await act(async () => {
            root.render(<ContentHarness transitionToken={2} hydrating />);
        });
        expect(animateCalls).toHaveLength(1);
        expect(animateCalls[0]?.element.dataset.testid).toBe('hydrating');
        expect(animateCalls[0]?.keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }]);
        expect(animateCalls[0]?.options).toEqual({
            duration: SESSION_HYDRATING_DURATION_MS,
            easing: SESSION_SWITCH_EASING,
            fill: 'none',
        });

        await act(async () => {
            root.render(<ContentHarness transitionToken={2} hydrating={false} branch="transcript" />);
        });
        expect(animateCalls).toHaveLength(2);
        expect(animateCalls[0]?.cancel).toHaveBeenCalledTimes(1);
        expect(animateCalls[1]?.element.dataset.testid).toBe('transcript');
        expect(animateCalls[1]?.options).toEqual({
            duration: SESSION_SWITCH_DURATION_MS,
            easing: SESSION_SWITCH_EASING,
            fill: 'none',
        });
    });

    test('replays cleanly when a cached React.Activity view returns with a new token and cancels on hide', async () => {
        await act(async () => {
            root.render(
                <React.Activity mode="visible">
                    <ContentHarness transitionToken={1} />
                </React.Activity>,
            );
        });
        expect(animateCalls).toHaveLength(1);

        await act(async () => {
            root.render(
                <React.Activity mode="hidden">
                    <ContentHarness transitionToken={0} />
                </React.Activity>,
            );
        });
        expect(animateCalls[0]?.cancel).toHaveBeenCalledTimes(1);

        await act(async () => {
            root.render(
                <React.Activity mode="visible">
                    <ContentHarness transitionToken={3} />
                </React.Activity>,
            );
        });
        expect(animateCalls).toHaveLength(2);
        expect(animateCalls[1]?.element.dataset.testid).toBe('transcript');
    });

    test('cancels in-flight animation on rapid consecutive switches', async () => {
        await act(async () => {
            root.render(<ContentHarness transitionToken={1} />);
        });
        await act(async () => {
            root.render(<ContentHarness transitionToken={2} />);
        });
        expect(animateCalls).toHaveLength(2);
        expect(animateCalls[0]?.cancel).toHaveBeenCalledTimes(1);
    });

    test('skips animation when reduced motion is preferred, inactive, expanded, or WAAPI is unavailable', async () => {
        reducedMotion = true;
        await act(async () => {
            root.render(<ContentHarness transitionToken={1} />);
        });
        expect(animateCalls).toHaveLength(0);

        reducedMotion = false;
        await act(async () => {
            root.render(<ContentHarness transitionToken={2} active={false} />);
        });
        await act(async () => {
            root.render(<ContentHarness transitionToken={3} expandedInput />);
        });
        expect(animateCalls).toHaveLength(0);

        // Missing WAAPI degrades cleanly without throwing.
        (HTMLElement.prototype as { animate?: unknown }).animate = undefined;
        await act(async () => {
            root.render(<ContentHarness transitionToken={4} />);
        });
        expect(animateCalls).toHaveLength(0);
    });
});

const HeaderTitleHarness: React.FC<{ identityKey: string | null; title: string }> = ({ identityKey, title }) => {
    const ref = useSessionHeaderTitleTransition(identityKey);
    return <span ref={ref} data-testid="header-title">{title}</span>;
};

describe('useSessionHeaderTitleTransition', () => {
    test('animates only when session identity changes, not on mount or same-session rename', async () => {
        await act(async () => {
            root.render(<HeaderTitleHarness identityKey="local:s1" title="Session 1" />);
        });
        expect(animateCalls).toHaveLength(0);

        // In-place rename keeps the same identityKey.
        await act(async () => {
            root.render(<HeaderTitleHarness identityKey="local:s1" title="Renamed Session 1" />);
        });
        expect(animateCalls).toHaveLength(0);

        // Switching to another session triggers the crisp title micro-transition.
        await act(async () => {
            root.render(<HeaderTitleHarness identityKey="local:s2" title="Session 2" />);
        });
        expect(animateCalls).toHaveLength(1);
        expect(animateCalls[0]?.keyframes).toEqual([
            { opacity: 0, transform: `translate3d(0, ${SESSION_HEADER_TITLE_OFFSET_PX}px, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
        ]);
        expect(animateCalls[0]?.options).toEqual({
            duration: SESSION_HEADER_TITLE_DURATION_MS,
            easing: SESSION_SWITCH_EASING,
            fill: 'none',
        });
    });
});
