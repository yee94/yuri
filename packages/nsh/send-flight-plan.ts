export type SendFlightRect = { x: number; y: number; width: number; height: number };
export type SendFlightSurface = SendFlightRect & { launchBottom?: number };
export type TranscriptViewport = { contentHeight: number; viewportHeight: number };
type Sample = { target: SendFlightRect; composerHeight: number; rowHeight: number; viewport?: TranscriptViewport | null; surface?: SendFlightSurface };
type Landing = SendFlightRect & { composerHeight: number; rowHeight: number; displacement: number; dx: number; dy: number; viewport?: TranscriptViewport };
type Decision = { kind: 'wait' | 'capture' | 'reveal' } | { kind: 'animate'; landing: Landing };

export const initialSendRowHeight = 1;
// Covers markdown layout of long text and the media stability + snapshot handshake; the composer keeps showing the sent text meanwhile.
export const sendFlightLayoutDeadline = 300, sendFlightDuration = 400, sendFlightEase: [number, number, number, number] = [.46, .04, .22, 1];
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
export function createSendFlightPlan(options: { composerHeight: number; reserveRow: boolean; media?: boolean; capture: boolean; requireUpward: boolean; sourceInset: number; textPadding: { x: number; y: number }; lineHeight?: number; tailOutset?: number; alignStartX?: boolean }) {
  const media = options.media || options.capture;
  let previous: Landing | undefined, phase: 'measuring' | 'capturing' | 'captured' | 'moving' | 'settled' = 'measuring';
  let snapshotSize: { width: number; height: number } | undefined, committedRowHeight = 0, committedViewport: TranscriptViewport | undefined;

  const textOrigin = (source: SendFlightRect, target: SendFlightRect) => {
    const dx = options.alignStartX
      ? source.x - (target.x + options.textPadding.x)
      : source.x + source.width / 2 - (target.x + target.width / 2);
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
