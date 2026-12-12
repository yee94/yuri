import { describe, expect, it } from 'vitest';
import { createSendFlightPlan, sendFlightDuration, sendFlightEase, sendFlightEaseX, sendFlightPreviousRowOffset, sendFlightScaleEase, sendFlightSpringDeadlineFor, sendFlightSpringXFor, sendFlightStartScaleX, sendFlightStartScaleY } from './send-flight-plan';

const source = { x: 20, y: 640, width: 260, height: 38 };
const target = { x: 100, y: 580, width: 260, height: 124 };
const sample = { target, rowHeight: 140, composerHeight: 60 };
const config = { composerHeight: 120, reserveRow: true, capture: false, requireUpward: false, sourceInset: 8, textPadding: { x: 12, y: 6 } };

describe('send flight placement', () => {
  it('takes off on the first complete text measurement and commits row growth with composer shrink', () => {
    const plan = createSendFlightPlan(config);
    expect(plan.measure(source, { ...sample, rowHeight: 1 })).toEqual({ kind: 'wait' });
    expect(plan.measure(source, sample)).toMatchObject({ kind: 'animate', landing: {
      x: 100, y: 501, width: 260, height: 124, rowHeight: 140,
      composerHeight: 60, displacement: 79, dx: -80, dy: 141,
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
    expect(plan.measure(source, measured).kind).toBe('animate');
    expect(plan.finish(90, { contentHeight: 750, viewportHeight: 720 })).toBe(-30);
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
    expect(next.measure(source, sample).kind).toBe('animate');
  });

  it('waits for a visible upward destination when a queued item is delivered off the tail', () => {
    const plan = createSendFlightPlan({ ...config, reserveRow: false, requireUpward: true });
    const offscreen = { ...sample, target: { ...target, y: 710 }, rowHeight: 0 };
    expect(plan.measure(source, offscreen).kind).toBe('wait');
    expect(plan.measure(source, offscreen).kind).toBe('wait');
    const visible = { ...sample, rowHeight: 0 };
    expect(plan.measure(source, visible)).toMatchObject({ kind: 'animate', landing: { y: 580, displacement: 0 } });
  });

  it('returns one signed correction for content changed during flight', () => {
    const plan = createSendFlightPlan(config);
    expect(plan.measure(source, sample).kind).toBe('animate');
    expect(plan.finish(90)).toBe(-50);
    expect(plan.finish(190)).toBeUndefined();
  });
});

describe('text flight geometry', () => {
  const surface = { x: 0, y: 48, width: 390, height: 652 };
  const textPlan = (lineHeight: number) => createSendFlightPlan({ ...config, lineHeight, reserveRow: false });

  it.each([
    { font: 'session', lineHeight: 22, padding: 6 },
    { font: 'contact', lineHeight: 24.75, padding: 5 },
  ])('smoothly switches from top to bottom alignment at the $font line boundary', ({ lineHeight, padding }) => {
    const editor = { ...source, height: 16 + lineHeight };
    const landing = (bodyHeight: number) => {
      const plan = createSendFlightPlan({ ...config, lineHeight, textPadding: { x: 12, y: padding }, reserveRow: false });
      return plan.measure(editor, { ...sample, target: { ...target, height: bodyHeight + 2 * padding } });
    };
    const dy = (bodyHeight: number) => {
      const result = landing(bodyHeight);
      if (result.kind !== 'animate') throw new Error('Expected flight');
      return result.landing.dy;
    };
    const top = editor.y + 8 - target.y - padding;
    expect(dy(lineHeight)).toBe(top);
    expect(dy(2 * lineHeight)).toBe(top - lineHeight);
    expect(dy(1.5 * lineHeight - .01) - dy(1.5 * lineHeight + .01)).toBeCloseTo(.02);
  });

  it.each([
    { name: 'two wrapped lines', height: 56, y: 530 },
    { name: 'ten-line collapsed preview with disclosure control', height: 260, y: 320 },
    { name: 'unfolded long text which fits the transcript', height: 530, y: 70 },
  ])('keeps the measured $name inside the transcript throughout a 440ms iMessage-arc flight', ({ height, y }) => {
    const landing = { ...target, y, height };
    const visible = { ...surface, height: surface.height - sample.composerHeight };
    const { dx, dy } = textPlan(22).flightOffset(source, landing, visible);
    expect(dx).toBeLessThan(0);
    expect(dy).toBeGreaterThan(0);
    expect(sendFlightDuration).toBe(440);
    const [, y1, , y2] = sendFlightEase;
    const [, x1, , x2] = sendFlightEaseX;
    const [, s1, , s2] = sendFlightScaleEase;
    const sampleBezier = (t: number, p1: number, p2: number) => 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t ** 2 * p2 + t ** 3;
    let previous = Infinity;
    let previousScaleX = 0;
    let previousScaleY = 0;
    for (let frame = 0; frame <= 20; frame += 1) {
      const t = frame / 20;
      const easedY = sampleBezier(t, y1, y2);
      const easedX = sampleBezier(t, x1, x2);
      const easedScale = sampleBezier(t, s1, s2);
      const remainingY = 1 - easedY;
      const remainingX = 1 - easedX;
      const left = landing.x + dx * remainingX;
      const top = landing.y + dy * remainingY;
      const scaleX = sendFlightStartScaleX + (1 - sendFlightStartScaleX) * easedScale;
      const scaleY = sendFlightStartScaleY + (1 - sendFlightStartScaleY) * easedScale;
      expect(left).toBeGreaterThanOrEqual(surface.x);
      expect(left + landing.width).toBeLessThanOrEqual(surface.x + surface.width);
      expect(top).toBeGreaterThanOrEqual(surface.y);
      expect(top + landing.height).toBeLessThanOrEqual(surface.y + surface.height - sample.composerHeight);
      expect(top).toBeLessThan(previous);
      expect(scaleX).toBeGreaterThanOrEqual(previousScaleX);
      expect(scaleY).toBeGreaterThanOrEqual(previousScaleY);
      expect(scaleX).toBeLessThanOrEqual(1);
      expect(scaleY).toBeLessThanOrEqual(1);
      if (frame > 0 && frame < 20) expect(easedX).toBeGreaterThan(easedY);
      previous = top;
      previousScaleX = scaleX;
      previousScaleY = scaleY;
    }
    expect(previous).toBe(y);
    expect(previousScaleX).toBe(1);
    expect(previousScaleY).toBe(1);
  });

  it('relaxes horizontal spring stiffness and settle deadline for wide desktop top-left launches', () => {
    const narrow = sendFlightSpringXFor(80);
    const wide = sendFlightSpringXFor(680);
    expect(narrow.stiffness).toBe(210);
    expect(wide.stiffness).toBe(155);
    expect(wide.stiffness).toBeLessThan(narrow.stiffness);
    expect(sendFlightSpringDeadlineFor(80)).toBe(520);
    expect(sendFlightSpringDeadlineFor(680)).toBe(600);
  });

  it('lets an over-viewport message rise from the composer with its top clipped', () => {
    const height = 4_400;
    const y = 600 - height;
    const bubble = { ...target, y, height };
    const plan = textPlan(22);
    expect(plan.measure(source, { ...sample, target: bubble })).toMatchObject({ kind: 'animate', landing: bubble });
    const { dy } = plan.flightOffset(source, bubble, surface);
    expect(dy).toBeGreaterThan(0);
    expect(bubble.y + bubble.height + dy).toBeLessThanOrEqual(surface.y + surface.height);
  });

  it('bounds the flight from the native position after the List adopts its new footprint', () => {
    const plan = textPlan(22);
    const visible = { ...surface, height: surface.height - sample.composerHeight };
    const measured = { ...target, y: 370, height: 260 };
    expect(plan.flightOffset(source, measured, visible).dy).toBe(10);
    expect(plan.flightOffset(source, { ...measured, y: 395 }, visible)).toEqual({ dx: 0, dy: 0 });
    // A top behind the header still launches, from no lower than the visible bottom edge.
    expect(plan.flightOffset(source, { ...measured, y: 35 }, visible)).toEqual({ dx: -80, dy: visible.y + visible.height - 35 - 260 });
  });

  it.each([true, false])('keeps an attachment inside the composer boundary when capture succeeds=%s', (captured) => {
    const plan = createSendFlightPlan({ ...config, reserveRow: false, media: true, capture: true, textPadding: { x: 0, y: 0 } });
    const origin = { ...source, y: 535 };
    const attachment = { ...target, y: 200, height: 180 };
    const surface = { x: 0, y: 60, width: 390, height: 460 };
    const sample = { target: attachment, composerHeight: 0, rowHeight: 180, surface };
    expect(plan.measure(origin, sample).kind).toBe('wait');
    expect(plan.measure(origin, sample).kind).toBe('capture');
    plan.captureFinished(captured ? attachment : undefined);
    const placed = plan.measure(origin, sample);
    expect(placed).toMatchObject({ kind: 'animate', landing: { dy: 140 } });
    if (placed.kind === 'animate') expect(placed.landing.y + placed.landing.dy + placed.landing.height).toBe(520);
  });

  it.each([false, true])('reveals oversized media from the first measurement but still flies oversized text (media=%s)', (media) => {
    const plan = createSendFlightPlan({ ...config, media, capture: media });
    expect(plan.measure(source, { ...sample, target: { ...target, height: 540 }, surface }).kind).toBe(media ? 'wait' : 'animate');
    const oversized = createSendFlightPlan({ ...config, media, capture: media });
    expect(oversized.measure(source, { ...sample, target: { ...target, height: 700 }, surface }).kind).toBe(media ? 'reveal' : 'animate');
  });

  it('keeps a previous reply above the bubble when the long draft leaves little room for the push', () => {
    const before = sendFlightPreviousRowOffset(300, 60);
    expect(before).toBe(60);
    expect(sendFlightPreviousRowOffset(before, 13)).toBe(13);
    expect(sendFlightPreviousRowOffset(before, 0)).toBe(0);
    expect(sendFlightPreviousRowOffset(before, 70)).toBe(before);
    expect(sendFlightPreviousRowOffset(-12, 5)).toBe(-12);
  });

  it('stops the take-off above the transcript when a starter button was higher up', () => {
    const y = 53;
    const starter = { ...source, y: 0 };
    expect(textPlan(22).flightOffset(starter, { ...target, y, height: 34 }, surface)).toMatchObject({ dy: -5 });
  });

  it('keeps the contact bubble tail inside the right edge when launching from a right-aligned source', () => {
    const plan = createSendFlightPlan({ ...config, lineHeight: 24, tailOutset: 8 });
    const bubble = { x: 290, y: 530, width: 88, height: 36 };
    expect(plan.flightOffset({ ...source, x: 315 }, bubble, surface).dx).toBe(4);
  });

  it('launches text bubbles from the real composer center while capping at launchBottom above the keyboard', () => {
    const plan = textPlan(22);
    const keyboardSurface = { x: 0, y: 116, width: 402, height: 289, launchBottom: 539 };
    const editor = { x: 24, y: 437, width: 354, height: 52 };
    const bubble = { x: 263, y: 212, width: 127, height: 34 };
    const offset = plan.flightOffset(editor, bubble, keyboardSurface);
    expect(offset).toEqual({ dx: -125.5, dy: 227 });
    expect(bubble.x + offset.dx + bubble.width / 2).toBe(editor.x + editor.width / 2);
    expect(bubble.y + offset.dy).toBe(439);
    expect(bubble.y + bubble.height + offset.dy).toBeLessThanOrEqual(539);

    // Tall bubble whose bottom would cross the keyboard top is clamped at launchBottom.
    const tallBubble = { x: 80, y: 120, width: 290, height: 260 };
    const tallEditor = { x: 24, y: 480, width: 354, height: 50 };
    const clamped = plan.flightOffset(tallEditor, tallBubble, keyboardSurface);
    expect(tallBubble.y + tallBubble.height + clamped.dy).toBeLessThanOrEqual(539);
  });

  it('keeps media flights bounded by the composer top even when launchBottom extends below it', () => {
    const plan = createSendFlightPlan({ ...config, reserveRow: false, media: true, capture: false, textPadding: { x: 0, y: 0 } });
    const origin = { ...source, y: 535 };
    const attachment = { ...target, y: 200, height: 180 };
    const extendedSurface = { x: 0, y: 60, width: 390, height: 460, launchBottom: 800 };
    const offset = plan.flightOffset(origin, attachment, extendedSurface);
    expect(attachment.y + offset.dy + attachment.height).toBe(520);
  });

  it('aligns wide desktop text launches to the left-aligned composer text origin', () => {
    const plan = createSendFlightPlan({
      ...config,
      reserveRow: false,
      sourceInset: 0,
      textPadding: { x: 12, y: 6 },
      lineHeight: 22,
      alignStartX: true,
    });
    const desktopSurface = { x: 240, y: 48, width: 1040, height: 612, launchBottom: 780 };
    const editor = { x: 376, y: 690, width: 768, height: 44 };
    const bubble = { x: 1080, y: 260, width: 56, height: 34 };
    const offset = plan.flightOffset(editor, bubble, desktopSurface);
    expect(offset).toEqual({ dx: 376 - (1080 + 12), dy: 690 - 260 - 6 });
    expect(bubble.x + offset.dx + 12).toBe(editor.x);
    expect(bubble.y + offset.dy + 6).toBe(editor.y);
  });
});
