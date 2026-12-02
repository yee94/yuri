export type SendFlightRect = { x: number; y: number; width: number; height: number };

export type TranscriptViewport = { contentHeight: number; viewportHeight: number };
type Sample = { target: SendFlightRect; composerHeight: number; rowHeight: number; viewport?: TranscriptViewport | null };
type Landing = SendFlightRect & { composerHeight: number; rowHeight: number; displacement: number; dx: number; dy: number; multiline: boolean; exceedsSource: boolean; viewport?: TranscriptViewport };
type Decision = { kind: 'wait' | 'capture' | 'reveal' } | { kind: 'animate'; landing: Landing };

export const initialSendRowHeight = 1;
const tolerance = .5;

/** Upward movement of a top edge above a footprint change while the List follows the bottom. */
export function bottomScrollDelta(delta: number, viewport?: TranscriptViewport | null) {
  if (!viewport) return delta;
  const overflow = viewport.contentHeight - viewport.viewportHeight;
  return Math.max(0, overflow + delta) - Math.max(0, overflow);
}

/** The landing already follows the reply motion. Add only the remaining composer displacement. */
export function sendFlightComposerOffset(composerDelta: number, reply: { netDelta: number; scrollDelta: number }, viewport?: TranscriptViewport) {
  if (!viewport) return -composerDelta;
  return reply.scrollDelta - bottomScrollDelta(reply.netDelta + composerDelta, viewport);
}

/** A single send's geometry and capture handshake. All positions are untransformed layout coordinates. */
export function createSendFlightPlan(options: { composerHeight: number; reserveRow: boolean; capture: boolean; requireUpward: boolean; sourceInset: number; textPadding: { x: number; y: number }; lineHeight?: number }) {
  let previous: Landing | undefined;
  let phase: 'measuring' | 'capturing' | 'captured' | 'moving' | 'settled' = 'measuring';
  let snapshotSize: { width: number; height: number } | undefined;
  let committedRowHeight = 0;
  let committedViewport: TranscriptViewport | undefined;

  return {
    measure(source: SendFlightRect, sample: Sample): Decision {
      if (phase === 'capturing' || phase === 'moving' || phase === 'settled') return { kind: 'wait' };
      const { target, composerHeight, rowHeight, viewport } = sample;
      const values = [source.x, source.y, target.x, target.y, target.width, target.height, composerHeight, rowHeight];
      if (!values.every(Number.isFinite) || target.width <= 0 || target.height <= 0 || (options.reserveRow && rowHeight <= initialSendRowHeight)) {
        previous = undefined;
        return { kind: 'wait' };
      }

      const heightDifference = snapshotSize ? snapshotSize.height - target.height : 0;
      const reservedDifference = options.reserveRow ? heightDifference : 0;
      const fullRowHeight = rowHeight + reservedDifference;
      const footprintDelta = options.reserveRow ? fullRowHeight - initialSendRowHeight + composerHeight - options.composerHeight : 0;
      const displacement = bottomScrollDelta(footprintDelta, viewport);
      const y = target.y - displacement;
      // The input and the bubble can wrap at different widths. Align the bottom for multi-line text so the last
      // visible line remains the reference even when the input has scrolled.
      const multiline = !options.capture && !!options.lineHeight && target.height - 2 * options.textPadding.y > options.lineHeight * 1.5;
      const sourceText = Number.isFinite(source.height) ? source.height - 2 * options.sourceInset : 0;
      const top = source.y + options.sourceInset - y - options.textPadding.y;
      const bottom = source.y + options.sourceInset + sourceText - (y + target.height - options.textPadding.y);
      const landing = { ...target, y, rowHeight: fullRowHeight, composerHeight, displacement,
        dx: source.x - target.x - options.textPadding.x,
        dy: multiline && sourceText > 0 ? bottom : top,
        multiline, exceedsSource: multiline && sourceText > 0 && target.height - 2 * options.textPadding.y > sourceText + tolerance,
        viewport: viewport ? { contentHeight: viewport.contentHeight + footprintDelta, viewportHeight: viewport.viewportHeight } : undefined };
      const stable = previous && Math.abs(previous.x - landing.x) <= tolerance && Math.abs(previous.y - y) <= tolerance
        && previous.width === target.width && previous.height === target.height
        && previous.rowHeight === fullRowHeight && previous.composerHeight === composerHeight
        && Math.abs(previous.displacement - displacement) <= tolerance;
      previous = landing;
      if (!stable || (options.requireUpward && landing.dy < 0)) return { kind: 'wait' };

      if (options.capture && phase === 'measuring') {
        phase = 'capturing';
        return { kind: 'capture' };
      }
      if (snapshotSize && Math.abs(snapshotSize.width - target.width) > tolerance) {
        phase = 'settled';
        return { kind: 'reveal' };
      }
      // Keep the captured footer and row footprint until the snapshot lands.
      landing.height += heightDifference;
      phase = 'moving';
      committedRowHeight = landing.rowHeight;
      committedViewport = landing.viewport;
      return { kind: 'animate', landing };
    },
    captureFinished(size?: { width: number; height: number }) {
      if (phase !== 'capturing') return false;
      snapshotSize = size;
      phase = 'captured';
      return true;
    },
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
