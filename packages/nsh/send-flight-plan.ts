export type SendFlightRect = { x: number; y: number; width: number; height: number };
export type SendFlightSurface = SendFlightRect & { launchBottom?: number };
export type TranscriptViewport = { contentHeight: number; viewportHeight: number };
type Sample = { target: SendFlightRect; composerHeight: number; rowHeight: number; viewport?: TranscriptViewport | null; surface?: SendFlightSurface };
type Landing = SendFlightRect & { composerHeight: number; rowHeight: number; displacement: number; dx: number; dy: number; viewport?: TranscriptViewport };
type Decision = { kind: 'wait' | 'capture' | 'reveal' } | { kind: 'animate'; landing: Landing };

export const initialSendRowHeight = 1;
// Covers markdown layout of long text and the media stability + snapshot handshake; the composer keeps showing the sent text meanwhile.
export const sendFlightLayoutDeadline = 300, sendFlightDetachedLayoutDeadline = 550, sendFlightDuration = 440;
// Crisp Apple-style deceleration curve for timing fallbacks & synchronized New Session composer glide.
export const sendFlightEase: [number, number, number, number] = [.22, .72, .22, 1];
export const sendFlightEaseX: [number, number, number, number] = [.18, .82, .20, 1];
export const sendFlightScaleEase: [number, number, number, number] = [.18, .80, .22, 1];
// Native UI-thread physical spring parameters tuned for silky, unhurried iMessage feel:
// - Y: brisk lift out of the composer (~320ms to target) with a soft ~0.6% cushion settle, forming an upward arch above the composer.
// - X: distance-adaptive critically-damped spring (tighter for narrow mobile / long lines; gentler for wide desktop short messages so launching from the exact top-left text origin glides smoothly without strobing).
// - Bloom: anchored jelly expansion (scaleX 0.88 -> 1, scaleY 0.84 -> 1) with gentle +4% organic cushion pop.
// - Prior: slightly softer cushion spring pushing preceding rows upward in unison.
export const sendFlightSpringY = { stiffness: 225, damping: 25.5, mass: 1 } as const;
export const sendFlightSpringYClamped = { stiffness: 225, damping: 30, mass: 1 } as const;
export const sendFlightSpringX = { stiffness: 210, damping: 28.5, mass: 1 } as const;
export const sendFlightSpringBloom = { stiffness: 230, damping: 21.5, mass: 1 } as const;
export const sendFlightSpringPrior = { stiffness: 180, damping: 23.5, mass: 1 } as const;
export const sendFlightSpringDeadlineMs = 520;
export const sendFlightOpacityDuration = 110, sendFlightStartOpacity = .72, sendFlightStatusLeadMs = 260;
export const sendFlightStartScaleX = .90, sendFlightStartScaleY = .86, sendFlightScaleMaxHeight = 260;
// Keep desktop takeoff right at the upper lip of the composer so the bubble stays clear of
// the NSGlassEffectView card below (avoids per-frame Liquid Glass re-blurring on macOS).
export const sendFlightDesktopLaunchTuck = 8;

/** Scales horizontal spring stiffness smoothly with travel distance so wide desktop top-left launches glide gracefully without streaking. */
export function sendFlightSpringXFor(absDx: number) {
  const t = Math.max(0, Math.min(1, (absDx - 120) / 560));
  const stiffness = Math.round(sendFlightSpringX.stiffness - t * 55); // 210 -> 155
  const damping = Math.round(2 * 0.98 * Math.sqrt(stiffness) * 10) / 10;
  return { stiffness, damping, mass: 1 } as const;
}

/** Gives wide horizontal desktop flights slightly more settle headroom so teardown has < 2.5px residual. */
export function sendFlightSpringDeadlineFor(absDx: number) {
  const t = Math.max(0, Math.min(1, (absDx - 120) / 560));
  return Math.round(sendFlightSpringDeadlineMs + t * 80); // 520ms -> 600ms
}
const tolerance = .5;

export function createSendFlightLayoutGate() {
  let readyPart: string | undefined;
  return { markReady(part: string) { readyPart = part; }, ready: (part: string, waitsForChild: boolean) => !waitsForChild || readyPart === part };
}
/** The preceding rows can only borrow the space the incoming bubble leaves below them. */
export const sendFlightPreviousRowOffset = (displacement: number, bubbleOffset: number) => Math.min(displacement, Math.max(0, bubbleOffset));
/** Upward movement of a top edge above a footprint change while the List follows the bottom. */
export function bottomScrollDelta(delta: number, viewport?: TranscriptViewport | null) {
  if (!viewport) return delta;
  const overflow = viewport.contentHeight - viewport.viewportHeight;
  return Math.max(0, overflow + delta) - Math.max(0, overflow);
}
/** `clipStart` lets a box taller than the surface rise with its top already clipped by the header. */
const visibleOffset = (desired: number, start: number, end: number, min: number, max: number, clipStart = false) =>
  (!clipStart && start < min) || end > max ? 0 : Math.min(max - end, Math.max(clipStart && start < min ? -Infinity : min - start, desired));

/** A single send's geometry and capture handshake. All positions are untransformed layout coordinates. */
export function createSendFlightPlan(options: { composerHeight: number; reserveRow: boolean; media?: boolean; capture: boolean; requireUpward: boolean; sourceInset: number; textPadding: { x: number; y: number }; lineHeight?: number; tailOutset?: number; alignStartX?: boolean; maxAbsDx?: number }) {
  const media = options.media || options.capture;
  let previous: Landing | undefined, phase: 'measuring' | 'capturing' | 'captured' | 'moving' | 'settled' = 'measuring';
  let snapshotSize: { width: number; height: number } | undefined, committedRowHeight = 0, committedViewport: TranscriptViewport | undefined;

  const textOrigin = (source: SendFlightRect, target: SendFlightRect) => {
    const rawDx = options.alignStartX
      ? source.x - (target.x + options.textPadding.x)
      : source.x + source.width / 2 - (target.x + target.width / 2);
    const dx = options.maxAbsDx !== undefined && options.maxAbsDx >= 0
      ? Math.max(-options.maxAbsDx, Math.min(options.maxAbsDx, rawDx))
      : rawDx;
    const top = source.y + options.sourceInset - target.y - options.textPadding.y;
    // Blend the two anchors as the actual bubble grows from one line to two.
    const bodyH = target.height - 2 * options.textPadding.y;
    const lower = options.lineHeight && source.height > 2 * options.sourceInset ? Math.max(0, Math.min(1, (bodyH - options.lineHeight) / options.lineHeight)) : 0;
    return { dx, dy: top + lower * (lower ? source.height - 2 * options.sourceInset - bodyH : 0) };
  };
  function flightOffset(source: SendFlightRect, target: SendFlightRect, surface: SendFlightSurface) {
    const bottom = surface.y + surface.height, right = surface.x + surface.width, paintedRight = target.x + target.width + (media ? 0 : options.tailOutset ?? 0);
    // Long text lands with its bottom in view and its top behind the header; it still rises from the composer.
    if ((media && target.y < surface.y) || target.y + target.height > bottom || target.x < surface.x || paintedRight > right) return { dx: 0, dy: 0 };
    const { dx, dy } = textOrigin(source, target);
    if ((media || options.requireUpward) && dy <= 0) return { dx: 0, dy: 0 };
    const maxBottom = !media && surface.launchBottom !== undefined ? Math.max(bottom, surface.launchBottom) : bottom;
    return { dx: media ? 0 : visibleOffset(dx, target.x, paintedRight, surface.x, right), dy: visibleOffset(dy, target.y, target.y + target.height, surface.y, maxBottom, !media) };
  }

  return {
    flightOffset,
    measure(source: SendFlightRect, sample: Sample): Decision {
      if (phase === 'capturing' || phase === 'moving' || phase === 'settled') return { kind: 'wait' };
      const { target, composerHeight, rowHeight, viewport, surface } = sample;
      if (![source.x, source.y, target.x, target.y, target.width, target.height, composerHeight, rowHeight].every(Number.isFinite) || target.width <= 0 || target.height <= 0 || (options.reserveRow && rowHeight <= initialSendRowHeight)) {
        previous = undefined; return { kind: 'wait' };
      }
      const heightDiff = snapshotSize ? snapshotSize.height - target.height : 0, fullRowHeight = rowHeight + (options.reserveRow ? heightDiff : 0);
      const footprintDelta = options.reserveRow ? fullRowHeight - initialSendRowHeight + composerHeight - options.composerHeight : 0;
      const displacement = bottomScrollDelta(footprintDelta, viewport), y = target.y - displacement, placed = { ...target, y, height: target.height + heightDiff };
      if (surface && ((media && placed.height > surface.height) || placed.width + (media ? 0 : options.tailOutset ?? 0) > surface.width)) { phase = 'settled'; return { kind: 'reveal' }; }
      const origin = textOrigin(source, placed);
      if (options.requireUpward && origin.dy < 0) { previous = undefined; return { kind: 'wait' }; }
      // Keep the captured footer and row footprint until the snapshot lands.
      const landing = { ...placed, rowHeight: fullRowHeight, composerHeight, displacement, ...(surface ? flightOffset(source, placed, surface) : origin), viewport: viewport ? { contentHeight: viewport.contentHeight + footprintDelta, viewportHeight: viewport.viewportHeight } : undefined };
      if (media) {
        const stable = previous && Math.abs(previous.x - landing.x) <= tolerance && Math.abs(previous.y - y) <= tolerance && previous.width === target.width && previous.height === target.height && previous.rowHeight === fullRowHeight && previous.composerHeight === composerHeight && Math.abs(previous.displacement - displacement) <= tolerance;
        previous = { ...landing, height: target.height };
        if (!stable) return { kind: 'wait' };
      }
      if (options.capture && phase === 'measuring') { phase = 'capturing'; return { kind: 'capture' }; }
      if (snapshotSize && Math.abs(snapshotSize.width - target.width) > tolerance) { phase = 'settled'; return { kind: 'reveal' }; }
      phase = 'moving'; committedRowHeight = landing.rowHeight; committedViewport = landing.viewport;
      return { kind: 'animate', landing };
    },
    captureFinished(size?: { width: number; height: number }) { if (phase !== 'capturing') return false; snapshotSize = size; phase = 'captured'; return true; },
    finish(rowHeight: number, viewport = committedViewport) {
      if (phase !== 'moving') return undefined;
      phase = 'settled';
      if (!options.reserveRow || !Number.isFinite(rowHeight) || rowHeight <= initialSendRowHeight) return 0;
      const change = bottomScrollDelta(rowHeight - committedRowHeight, viewport);
      return Math.abs(change) > tolerance ? change : 0;
    },
    stop() { phase = 'settled'; },
  };
}
