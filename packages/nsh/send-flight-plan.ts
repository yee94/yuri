export type SendFlightRect = { x: number; y: number; width: number; height: number };

type Sample = { target: SendFlightRect; composerHeight: number; rowHeight: number };
/** `reveal` is how far the bubble's top starts below its own top: the bubble grows from the input's visible box to its full height. */
type Landing = SendFlightRect & { composerHeight: number; rowHeight: number; displacement: number; dx: number; dy: number; reveal: number };
type Decision = { kind: 'wait' | 'capture' | 'reveal' } | { kind: 'animate'; landing: Landing };

export const initialSendRowHeight = 1;
const tolerance = .5;

/** A single send's geometry and capture handshake. All positions are untransformed layout coordinates. */
export function createSendFlightPlan(options: { composerHeight: number; reserveRow: boolean; capture: boolean; requireUpward: boolean; sourceInset: number; textPadding: { x: number; y: number }; lineHeight?: number }) {
  let previous: Landing | undefined;
  let phase: 'measuring' | 'capturing' | 'captured' | 'moving' | 'settled' = 'measuring';
  let snapshotSize: { width: number; height: number } | undefined;
  let committedRowHeight = 0;

  return {
    measure(source: SendFlightRect, sample: Sample): Decision {
      if (phase === 'capturing' || phase === 'moving' || phase === 'settled') return { kind: 'wait' };
      const { target, composerHeight, rowHeight } = sample;
      const values = [source.x, source.y, target.x, target.y, target.width, target.height, composerHeight, rowHeight];
      if (!values.every(Number.isFinite) || target.width <= 0 || target.height <= 0 || (options.reserveRow && rowHeight <= initialSendRowHeight)) {
        previous = undefined;
        return { kind: 'wait' };
      }

      const displacement = options.reserveRow ? rowHeight - initialSendRowHeight + composerHeight - options.composerHeight : 0;
      const y = target.y - displacement;
      // The input wraps at its own width and the bubble at another, so only one edge of the text can line up. A single
      // line keeps its first line where it was; a multi-line bubble keeps its last line on the input's last visible line,
      // where the caret was, and the lines the input did not show are revealed as the bubble grows upward.
      const multiline = !options.capture && !!options.lineHeight && target.height - 2 * options.textPadding.y > options.lineHeight * 1.5;
      const sourceText = Number.isFinite(source.height) ? source.height - 2 * options.sourceInset : 0;
      const top = source.y + options.sourceInset - y - options.textPadding.y;
      const bottom = source.y + options.sourceInset + sourceText - (y + target.height - options.textPadding.y);
      const landing = { ...target, y, rowHeight, composerHeight, displacement,
        dx: source.x - target.x - options.textPadding.x,
        dy: multiline && sourceText > 0 ? bottom : top,
        reveal: multiline && sourceText > 0 ? Math.max(0, target.height - sourceText - 2 * options.textPadding.y) : 0 };
      const stable = previous && Math.abs(previous.x - landing.x) <= tolerance && Math.abs(previous.y - y) <= tolerance
        && previous.width === target.width && previous.height === target.height
        && previous.rowHeight === rowHeight && previous.composerHeight === composerHeight;
      previous = landing;
      const heightDifference = snapshotSize ? snapshotSize.height - target.height : 0;
      const reservedDifference = options.reserveRow ? heightDifference : 0;
      if (!stable || (options.requireUpward && landing.dy + reservedDifference < 0)) return { kind: 'wait' };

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
      landing.rowHeight += reservedDifference;
      landing.displacement += reservedDifference;
      landing.y -= reservedDifference;
      landing.dy += reservedDifference;
      phase = 'moving';
      committedRowHeight = landing.rowHeight;
      return { kind: 'animate', landing };
    },
    captureFinished(size?: { width: number; height: number }) {
      if (phase !== 'capturing') return false;
      snapshotSize = size;
      phase = 'captured';
      return true;
    },
    finish(rowHeight: number) {
      if (phase !== 'moving') return undefined;
      phase = 'settled';
      if (!options.reserveRow || !Number.isFinite(rowHeight) || rowHeight <= initialSendRowHeight) return 0;
      const change = rowHeight - committedRowHeight;
      return Math.abs(change) > tolerance ? change : 0;
    },
    stop() { phase = 'settled'; },
  };
}
