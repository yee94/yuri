import { describe, expect, it } from 'vitest';
import { createSendFlightPlan } from './send-flight-plan';

const source = { x: 20, y: 640, width: 260, height: 38 };
const target = { x: 100, y: 580, width: 260, height: 124 };
const sample = { target, rowHeight: 140, composerHeight: 60 };
const config = { composerHeight: 120, reserveRow: true, capture: false, requireUpward: false, sourceInset: 8, textPadding: { x: 12, y: 6 } };

describe('send flight placement', () => {
  it('waits for the full inverted row and combines its growth with the composer shrink in one commit', () => {
    const plan = createSendFlightPlan(config);
    expect(plan.measure(source, { ...sample, rowHeight: 1 })).toEqual({ kind: 'wait' });
    expect(plan.measure(source, sample)).toEqual({ kind: 'wait' });
    expect(plan.measure(source, sample)).toMatchObject({ kind: 'animate', landing: {
      x: 100, y: 501, width: 260, height: 124, rowHeight: 140,
      composerHeight: 60, displacement: 79, dx: -92, dy: 141,
    } });
    expect(plan.measure(source, sample)).toEqual({ kind: 'wait' });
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
