import { describe, expect, it } from 'vitest';
import { createSendFlightPlan, sendFlightComposerOffset } from './send-flight-plan';

const source = { x: 20, y: 640, width: 260, height: 38 };
const target = { x: 100, y: 580, width: 260, height: 124 };
const sample = { target, rowHeight: 140, composerHeight: 60 };
const config = { composerHeight: 120, reserveRow: true, capture: false, requireUpward: false, sourceInset: 8, textPadding: { x: 12, y: 6 } };

describe('send flight placement', () => {
  it('waits for the full row and combines its growth with the composer shrink in one commit', () => {
    const plan = createSendFlightPlan(config);
    expect(plan.measure(source, { ...sample, rowHeight: 1 })).toEqual({ kind: 'wait' });
    expect(plan.measure(source, sample)).toEqual({ kind: 'wait' });
    expect(plan.measure(source, sample)).toMatchObject({ kind: 'animate', landing: {
      x: 100, y: 501, width: 260, height: 124, rowHeight: 140,
      composerHeight: 60, displacement: 79, dx: -92, dy: 141,
    } });
    expect(plan.measure(source, sample)).toEqual({ kind: 'wait' });
  });

  it.each([
    { name: 'first message at the top', contentHeight: 160, y: 28, displacement: 0 },
    { name: 'append within a short conversation', contentHeight: 550, y: 400, displacement: 0 },
    { name: 'append across the viewport boundary', contentHeight: 680, y: 540, displacement: 39 },
    { name: 'append at the bottom of a long conversation', contentHeight: 900, y: 580, displacement: 79 },
  ])('places the flight for $name', ({ contentHeight, y, displacement }) => {
    const plan = createSendFlightPlan(config);
    const measured = { ...sample, target: { ...target, y }, viewport: { contentHeight, viewportHeight: 720 } };
    expect(plan.measure(source, measured).kind).toBe('wait');
    expect(plan.measure(source, measured)).toMatchObject({ kind: 'animate', landing: {
      y: y - displacement, dy: 642 - y + displacement, displacement,
      viewport: { contentHeight: contentHeight + 79, viewportHeight: 720 },
    } });
  });

  it.each([
    { name: 'short', contentHeight: 500, displacement: 0, release: 0 },
    { name: 'crossing', contentHeight: 635, displacement: 18, release: -18 },
    { name: 'long', contentHeight: 850, displacement: 103, release: -24 },
  ])('accounts for a frozen attachment and its release in a $name conversation', ({ contentHeight, displacement, release }) => {
    const plan = createSendFlightPlan({ ...config, capture: true });
    const measured = { ...sample, viewport: { contentHeight, viewportHeight: 720 } };
    expect(plan.measure(source, measured).kind).toBe('wait');
    expect(plan.measure(source, measured).kind).toBe('capture');
    plan.captureFinished({ width: target.width, height: target.height + 24 });
    expect(plan.measure(source, measured).kind).toBe('wait');
    expect(plan.measure(source, measured)).toMatchObject({ kind: 'animate', landing: {
      y: target.y - displacement, dy: 62 + displacement, height: target.height + 24, rowHeight: 164, displacement,
    } });
    expect(plan.finish(140)).toBe(release);
  });

  it('uses the final viewport when the footprint changes during snapshot flight', () => {
    const plan = createSendFlightPlan(config);
    const measured = { ...sample, viewport: { contentHeight: 500, viewportHeight: 720 } };
    expect(plan.measure(source, measured).kind).toBe('wait');
    expect(plan.measure(source, measured).kind).toBe('animate');
    expect(plan.finish(90, { contentHeight: 750, viewportHeight: 720 })).toBe(-30);
  });

  it('aligns the bottom of a multi-line bubble and detects when it outgrows the source', () => {
    const plan = createSendFlightPlan({ ...config, lineHeight: 22 });
    plan.measure(source, sample);
    // Text bottoms: input 640 + 8 + 22 = 670, bubble 501 + 124 - 6 = 619.
    expect(plan.measure(source, sample)).toMatchObject({ kind: 'animate', landing: { dy: 51, multiline: true, exceedsSource: true } });
    const fitting = createSendFlightPlan({ ...config, lineHeight: 22 });
    const tallSource = { ...source, height: 128 };
    fitting.measure(tallSource, sample);
    expect(fitting.measure(tallSource, sample)).toMatchObject({ kind: 'animate', landing: { dy: 141, multiline: true, exceedsSource: false } });
    const single = createSendFlightPlan({ ...config, lineHeight: 22 });
    const line = { ...sample, target: { ...target, height: 34 } };
    single.measure(source, line);
    expect(single.measure(source, line)).toMatchObject({ kind: 'animate', landing: { dy: 141, multiline: false, exceedsSource: false } });
  });

  it('uses the new position after keyboard or scroll movement during a one-time snapshot', () => {
    const plan = createSendFlightPlan({ ...config, capture: true });
    expect(plan.measure(source, sample).kind).toBe('wait');
    expect(plan.measure(source, sample).kind).toBe('capture');
    const moved = { ...sample, target: { ...target, y: 510 }, composerHeight: 95 };
    expect(plan.measure(source, moved).kind).toBe('wait');
    expect(plan.captureFinished(target)).toBe(true);
    expect(plan.captureFinished(target)).toBe(false);
    expect(plan.measure(source, moved).kind).toBe('wait');
    expect(plan.measure(source, moved)).toMatchObject({ kind: 'animate', landing: { y: 396, displacement: 114, dy: 246 } });
  });

  it('reveals a reflowed row when the captured dimensions no longer match', () => {
    const plan = createSendFlightPlan({ ...config, capture: true });
    plan.measure(source, sample);
    expect(plan.measure(source, sample).kind).toBe('capture');
    plan.captureFinished(target);
    const reflow = { ...sample, target: { ...target, width: 220, height: 155 }, rowHeight: 171 };
    expect(plan.measure(source, reflow).kind).toBe('wait');
    expect(plan.measure(source, reflow).kind).toBe('reveal');
    expect(plan.captureFinished(target)).toBe(false);
  });

  it('flies the frozen height when the Host adds a footer before takeoff, then settles the difference', () => {
    const plan = createSendFlightPlan({ ...config, capture: true });
    plan.measure(source, sample);
    expect(plan.measure(source, sample).kind).toBe('capture');
    plan.captureFinished(target);

    const echoed = { ...sample, target: { ...target, height: 148 }, rowHeight: 164 };
    expect(plan.measure(source, echoed).kind).toBe('wait');
    expect(plan.measure(source, echoed)).toMatchObject({ kind: 'animate', landing: { y: 501, height: 124, rowHeight: 140, displacement: 79 } });
    expect(plan.finish(164)).toBe(24);
  });

  it('releases a failed snapshot and proceeds with the normal presentation on older shells', () => {
    const plan = createSendFlightPlan({ ...config, capture: true });
    plan.measure(source, sample);
    expect(plan.measure(source, sample).kind).toBe('capture');
    expect(plan.captureFinished()).toBe(true);
    expect(plan.measure(source, sample).kind).toBe('animate');
  });

  it('ignores measurements and late captures after cancellation, even with a replacement send', () => {
    const cancelled = createSendFlightPlan({ ...config, capture: true });
    cancelled.measure(source, sample);
    expect(cancelled.measure(source, sample).kind).toBe('capture');
    cancelled.stop();
    const next = createSendFlightPlan(config);
    expect(cancelled.captureFinished(target)).toBe(false);
    expect(cancelled.measure(source, sample).kind).toBe('wait');
    expect(next.measure(source, sample).kind).toBe('wait');
    expect(next.measure(source, sample).kind).toBe('animate');
  });

  it('waits for a visible upward destination when a queued item is delivered off the tail', () => {
    const plan = createSendFlightPlan({ ...config, reserveRow: false, requireUpward: true });
    const offscreen = { ...sample, target: { ...target, y: 710 }, rowHeight: 0 };
    expect(plan.measure(source, offscreen).kind).toBe('wait');
    expect(plan.measure(source, offscreen).kind).toBe('wait');
    const visible = { ...sample, rowHeight: 0 };
    expect(plan.measure(source, visible).kind).toBe('wait');
    expect(plan.measure(source, visible)).toMatchObject({ kind: 'animate', landing: { y: 580, displacement: 0 } });
  });

  it('returns one signed correction for content changed during flight', () => {
    const plan = createSendFlightPlan(config);
    plan.measure(source, sample);
    expect(plan.measure(source, sample).kind).toBe('animate');
    expect(plan.finish(90)).toBe(-50);
    expect(plan.finish(190)).toBeUndefined();
  });
});

describe('composer changes during flight', () => {
  it.each([
    { contentHeight: 500, composerDelta: 30, replyDelta: 0, replyScroll: 0, offset: 0 },
    { contentHeight: 695, composerDelta: 20, replyDelta: 20, replyScroll: 0, offset: -15 },
    { contentHeight: 700, composerDelta: -20, replyDelta: 40, replyScroll: 20, offset: 20 },
    { contentHeight: 730, composerDelta: -50, replyDelta: 0, replyScroll: 0, offset: 10 },
    { contentHeight: 900, composerDelta: 30, replyDelta: 40, replyScroll: 40, offset: -30 },
  ])('computes the remaining displacement at content height $contentHeight', ({ contentHeight, composerDelta, replyDelta, replyScroll, offset }) => {
    expect(sendFlightComposerOffset(composerDelta, { netDelta: replyDelta, scrollDelta: replyScroll }, { contentHeight, viewportHeight: 720 })).toBe(offset);
  });
});
