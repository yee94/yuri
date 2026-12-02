import { Animated, batch, cleanup, computed, createAnimatedValue, effect, Image, nativeComponent, platform, reduceMotion, signal, Text, token, untracked, View, windowSize, type AnimatedNode, type AnimatedValue, type CompositeAnimation, type JSX, type Signal, type ViewRef } from 'nsh';
import { assistantAvatarMessageColors } from '../ui/src/lib/assistant-avatar/palette';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { assistantContactTextStyle } from './assistants-bubble';
import { assistantBubblePath } from './assistants-presentation';
import { nativeChatSurfaceStyle, nativeChatTextStyle } from './appearance';
import { createSendFlightPlan, initialSendRowHeight, sendFlightComposerOffset, type TranscriptViewport } from './send-flight-plan';

type Measurement = NonNullable<Awaited<ReturnType<ViewRef['measure']>>>;
export type NativeSendFlightSource = Promise<Measurement | null>;
type Flight = { id: string; text: string; source: Promise<Measurement | null>; reserveRow: boolean; previousRows: ReadonlySet<string>; media: boolean; initialComposerHeight: number; viewport: { width: number; height: number }; plan: ReturnType<typeof createSendFlightPlan> };
type Landing = { x: number; y: number; width: number; height: number };
type ReplyFootprint = { netDelta: number; scrollDelta: number };
type FlightPose = Landing & { dx: number; dy: number; multiline: boolean; exceedsSource: boolean; composerHeight: number; progress: ReturnType<typeof createAnimatedValue>; snapshot: boolean;
  page: { x: number; y: number }; viewport?: TranscriptViewport; shifted: Signal<ReplyFootprint & { upward: number }>; correction: { x: AnimatedValue; y: AnimatedValue }; releaseOffset?: AnimatedNode };
/** Row motion that owns layout changes after the send commits its footprint. */
export type NativeSendFlightFollow = { offset: (id: string) => AnimatedNode | undefined; observe: (id: string, listener: (delta: number, change?: ReplyFootprint) => void) => () => void };
const duration = 320;
const verticalEase: [number, number, number, number] = [.22, .3, .34, 1];
const longTextEase: [number, number, number, number] = [.3, .08, .34, 1];
const settleSpring = { stiffness: 320, damping: 34, mass: 1 };
const flightLineHeight = (contact: boolean) => {
  const body = nativeChatTextStyle('user');
  return contact ? body.fontSize * 1.65 : body.lineHeight ?? body.fontSize * 1.4;
};

/** Metrics describe the List's measured footprint, including the reserved row and the current composer inset. */
export function createNativeSendFlight(contact: boolean, composerHeight = () => 0, follow?: NativeSendFlightFollow, metrics?: () => TranscriptViewport | null) {
  const pending = signal<Flight | null>(null);
  const pose = signal<FlightPose | null>(null);
  const moving = signal(false);
  const rowHeight = signal(initialSendRowHeight);
  const capture = signal<Flight | null>(null);
  const previousRowOffset = signal<AnimatedNode | undefined>(undefined);
  const mountedRows = new Map<object, string>();
  let naturalHeight = 0;
  let surface: ViewRef | null = null;
  let destinationView: ViewRef | null = null;
  let measured: Flight | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let captureTimer: ReturnType<typeof setTimeout> | undefined;
  let finishCapture: ((size?: { width: number; height: number }) => void) | undefined;
  let frame: number | undefined;
  let animation: CompositeAnimation | undefined;
  let unfollow: (() => void) | undefined;
  function cancel() {
    unfollow?.();
    unfollow = undefined;
    pending()?.plan.stop();
    clearTimeout(timer);
    clearTimeout(captureTimer);
    finishCapture = undefined;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    measured = undefined;
    destinationView = null;
    naturalHeight = 0;
    animation?.stop();
    animation = undefined;
    batch(() => { pending.set(null); capture.set(null); pose.set(null); moving.set(false); rowHeight.set(initialSendRowHeight); previousRowOffset.set(undefined); });
  }
  cleanup(cancel);
  effect(() => {
    const flight = pending();
    if (!flight) return;
    const { width, height } = windowSize();
    if (reduceMotion() || width !== flight.viewport.width || height !== flight.viewport.height) cancel();
  });
  const reserves = (id: string) => pending()?.id === id && pending()?.reserveRow === true;
  // A followed text row keeps its natural height once committed; later changes move through the row motion.
  const follows = (flight: Flight | null) => !!follow && !!flight?.reserveRow && !flight.media;
  const locksRow = (id: string) => reserves(id) && !(follows(pending()) && pose());
  function settledY(current: FlightPose) {
    return sendFlightComposerOffset(composerHeight() - current.composerHeight, current.shifted(), current.viewport);
  }
  const owner = { pending, pose, moving, cancel, reserves, capture,
    captured(flight: Flight, size?: { width: number; height: number }) {
      if (capture() === flight) finishCapture?.(size);
    },
    composerInset: () => {
      const flight = pending();
      return flight?.reserveRow && !pose() ? flight.initialComposerHeight : composerHeight();
    },
    rowHeight: (id: string) => locksRow(id) ? rowHeight() : undefined,
    locksRow,
    settledY,
    snapshotOffset(id: string) {
      return pose()?.snapshot ? follow?.offset(id) : undefined;
    },
    /** Moves the overlay with every layout change its destination row has taken since the commit. */
    shift() {
      const flight = pending(), current = pose();
      if (!flight || !current) return undefined;
      const { x, y } = current.correction;
      const offset = follows(flight) ? follow!.offset(flight.id) : undefined;
      const moved = offset ? y.add(offset) : y;
      const { upward } = current.shifted();
      return { x, y: upward ? moved.sub(upward) : moved };
    },
    rowOffset: (id: string) => pending()?.previousRows.has(id) ? previousRowOffset() : undefined,
    trackRow(id: string) {
      const key = {};
      mountedRows.set(key, id);
      return () => {
        mountedRows.delete(key);
        if (pending()?.id === id && ![...mountedRows.values()].includes(id)) cancel();
      };
    },
    measureRow(id: string, height: number) {
      if (reserves(id) && height > initialSendRowHeight) naturalHeight = height;
    },
    ref(value: ViewRef | null) {
      surface = value;
      const flight = pending();
      if (value && flight && destinationView) owner.destination(flight.id, destinationView);
    },
    begin(id: string, text: string, source: NativeSendFlightSource, options: { sourceInset?: number; reserveRow?: boolean; media?: boolean; requireUpward?: boolean } = {}) {
      cancel();
      if (reduceMotion()) return;
      const { sourceInset = 0, reserveRow = false, media = false, requireUpward = !media && !reserveRow } = options;
      const previousRows = new Set(reserveRow ? mountedRows.values() : []);
      previousRows.delete(id);
      const initialComposerHeight = composerHeight();
      const plan = createSendFlightPlan({ composerHeight: initialComposerHeight, reserveRow, sourceInset,
        capture: media && (platform.os === 'ios' || platform.os === 'android'),
        requireUpward,
        textPadding: media ? { x: 0, y: 0 } : contact ? { x: 10, y: 5 } : { x: 12, y: 6 }, lineHeight: media ? undefined : flightLineHeight(contact) });
      pending.set({ id, text, source, reserveRow, previousRows, media, initialComposerHeight, viewport: windowSize(), plan });
      timer = setTimeout(cancel, contact ? 600 : 1500);
    },
    hidden: (id: string) => pending()?.id === id,
    media: (id: string) => pending()?.id === id && pending()?.media === true,
    hidesBubble: (id: string) => pending()?.id === id && pending()?.media === false,
    detach(view: ViewRef) { if (destinationView === view) cancel(); },
    destination(id: string, view: ViewRef) {
      const flight = pending();
      const root = surface;
      if (!flight || flight.id !== id) return;
      destinationView = view;
      if (flight === measured) return;
      if (!root && !flight.media) return;
      measured = flight;
      const aim = async () => {
        const [source, target, origin] = await Promise.all([flight.source, view.measure(), root?.measure()]);
        if (pending() !== flight) return;
        if (!source) { cancel(); return; }
        if (!target || (!flight.media && !origin) || (flight.reserveRow && !naturalHeight)) { frame = requestAnimationFrame(sample); return; }
        const viewport = metrics?.();
        if (metrics && flight.reserveRow && !viewport) { frame = requestAnimationFrame(sample); return; }
        const decision = flight.plan.measure({ ...source.pagePosition, ...source.bounds.size }, {
          target: { ...target.pagePosition, ...target.bounds.size }, composerHeight: composerHeight(), rowHeight: naturalHeight, viewport,
        });
        if (decision.kind === 'wait') { frame = requestAnimationFrame(sample); return; }
        if (decision.kind === 'reveal') { finish(); return; }
        if (decision.kind === 'capture') {
          finishCapture = size => {
            if (pending() !== flight || !flight.plan.captureFinished(size)) return;
            clearTimeout(captureTimer);
            finishCapture = undefined;
            if (!size) capture.set(null);
            frame = requestAnimationFrame(sample);
          };
          captureTimer = setTimeout(() => finishCapture?.(), 90);
          capture.set(flight);
          return;
        }
        if (decision.kind !== 'animate') return;
        const { displacement, rowHeight: fullHeight, ...landing } = decision.landing;
        const progress = createAnimatedValue(0);
        const shifted = signal({ upward: 0, netDelta: 0, scrollDelta: 0 });
        const correction = { x: createAnimatedValue(0), y: createAnimatedValue(0) };
        batch(() => {
          pose.set({ ...landing, x: landing.x - (origin?.pagePosition.x ?? 0), y: landing.y - (origin?.pagePosition.y ?? 0), progress, snapshot: capture() === flight,
            page: { x: landing.x, y: landing.y }, shifted, correction });
          if (flight.reserveRow && follow) unfollow = follow.observe(flight.id, (delta, change) => {
            if (!delta && !change?.netDelta && !change?.scrollDelta) return;
            const previous = untracked(shifted);
            shifted.set({ upward: previous.upward + delta,
              netDelta: previous.netDelta + (change?.netDelta ?? 0), scrollDelta: previous.scrollDelta + (change?.scrollDelta ?? 0) });
          });
          if (flight.reserveRow) {
            // Commit the footprint once and visually compensate only rows already on screen.
            if (displacement) previousRowOffset.set(progress.interpolate({ inputRange: [0, 1], outputRange: [displacement, 0], easing: landing.exceedsSource ? longTextEase : verticalEase }));
            rowHeight.set(fullHeight);
          }
        });
        frame = requestAnimationFrame(() => {
          if (pending() !== flight) return;
          clearTimeout(timer);
          moving.set(true);
          animation = Animated.timing(progress, { toValue: 1, duration, easing: 'linear' });
          timer = setTimeout(land, duration + 150);
          void animation.start().then(land, finish);
        });
      };
      function finish() { if (pending() === flight) cancel(); }
      const land = () => {
        const current = pose();
        if (pending() !== flight || !current) return;
        const estimated = current.viewport && { ...current.viewport,
          contentHeight: current.viewport.contentHeight + untracked(current.shifted).netDelta + composerHeight() - current.composerHeight };
        const correction = flight.plan.finish(naturalHeight, metrics?.() ?? estimated);
        if (correction === undefined) return;
        clearTimeout(timer);
        if (!current.snapshot && follows(flight)) { void settle(current).catch(finish); return; }
        if (!current.snapshot || !correction) { finish(); return; }
        const progress = createAnimatedValue(0);
        const releaseOffset = progress.interpolate({ inputRange: [0, 1], outputRange: [correction, 0], easing: verticalEase });
        batch(() => {
          capture.set(null);
          pose.set({ ...current, snapshot: false, releaseOffset });
          rowHeight.set(naturalHeight);
          previousRowOffset.set(releaseOffset);
        });
        animation = Animated.timing(progress, { toValue: 1, duration: 160, easing: 'linear' });
        timer = setTimeout(finish, 300);
        void animation.start().then(finish, finish);
      };
      // Hand over only where the real row is: a residual eases from the overlay's current place and speed.
      async function settle(current: FlightPose) {
        timer = setTimeout(finish, 600);
        const target = await (destinationView ?? view).measure();
        if (pending() !== flight || pose() !== current) return;
        if (!target) { finish(); return; }
        const expectedY = current.page.y - untracked(current.shifted).upward + settledY(current);
        const dx = target.pagePosition.x - current.page.x, dy = target.pagePosition.y - expectedY;
        if (Math.abs(dx) <= .5 && Math.abs(dy) <= .5) { finish(); return; }
        await Promise.all([current.correction.x.spring(dx, settleSpring), current.correction.y.spring(dy, settleSpring)]);
        finish();
      }
      function sample() { void aim().catch(finish); }
      sample();
    },
  };
  return owner;
}

export function NativeSendFlight(props: { flight: ReturnType<typeof createNativeSendFlight>; seed?: string }) {
  const flight = props.flight;
  const seed = props.seed;
  return <View ref={flight.ref} class="absolute inset-0" accessible={false} accessibilityElementsHidden style={{ zIndex: 8, pointerEvents: 'none' }}>
    <If when={flight.pending()?.media ? null : flight.pose()}>{value => {
      const { x, y, width, height, dx, dy, multiline, exceedsSource, progress } = value();
      const contact = seed !== undefined;
      const move = (from: number, easing: [number, number, number, number]) => progress.interpolate({ inputRange: [0, 1], outputRange: [from, 0], easing });
      const textX = move(dx, [.25, .52, .36, 1]);
      const textStyle = contact ? assistantContactTextStyle(true, seed) : nativeChatTextStyle('user');
      const foreground = String(token('foreground'));
      const outline = contact ? 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width + 16}" height="${height}" viewBox="0 0 ${width + 16} ${height}"><path fill="${assistantAvatarMessageColors(resolveAssistantAvatar(seed).color).background}" d="${assistantBubblePath(width, height, true)}"/></svg>`) : undefined;
      const shift = () => flight.shift();
      // The landing follows the composer as it shrinks after the measurement; the take-off stays on the input's text.
      const settled = () => flight.settledY(value());
      const rise = () => move(dy - settled(), exceedsSource ? longTextEase : verticalEase);
      const horizontal = () => {
        const correction = shift()?.x;
        return multiline ? correction?.add(textX) ?? textX : correction ?? 0;
      };
      // The complete bubble becomes visible at the input, before the upward motion gathers speed.
      const opacity = exceedsSource ? progress.interpolate({ inputRange: [0, .12, 1], outputRange: [.4, 1, 1] }) : undefined;
      return <View testID={seed === undefined ? 'session-send-flight' : 'assistant-send-flight'} style={{ position: 'absolute', left: x, top: y + settled(), width, height,
        opacity, transform: [{ translateX: horizontal() }, { translateY: shift() ? rise().add(shift()!.y) : rise() }] }}>
        <View class={contact ? undefined : 'bg-chat-user rounded-xl'} style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0,
          ...(contact ? {} : nativeSessionUserBubbleStyle()),
          // The bubble is solid almost from take-off, so flying text never shows over the rows and chips it passes.
          opacity: multiline ? undefined : progress.interpolate({ inputRange: [0, .12, 1], outputRange: [0, 1, 1] }),
          transformOrigin: 'top right', transform: multiline ? undefined : [{ scaleX: textX.mul(-1 / width).add(1) }],
        }}><If when={outline}>{src => <Image src={src()} style={{ position: 'absolute', left: -8, top: 0, width: width + 16, height, objectFit: 'fill' }} />}</If></View>
        <View testID="send-flight-text-frame" style={{ width, height, paddingHorizontal: contact ? 10 : 12, paddingTop: contact ? 5 : 6, transform: multiline ? undefined : [{ translateX: textX }] }}>
          <Text style={{ ...textStyle, color: progress.interpolate({ inputRange: [0, .45, 1], outputRange: [foreground, foreground, String(textStyle.color ?? foreground)] }) }}>{flight.pending()?.text}</Text>
        </View>
      </View>;
    }}</If>
  </View>;
}

const SendRowSnapshot = nativeComponent<Record<never, never>, { ready: { width: number; height: number }; unavailable: Record<never, never> }>(
  'yuri.chat.sendRowSnapshot', { props: [], events: ['ready', 'unavailable'] },
);

export function NativeSendFlightRow(props: { flight: ReturnType<typeof createNativeSendFlight>; id: string; hasAttachments?: boolean; render: (measure: (height: number) => void) => JSX.Element }) {
  // Host echoes replace the row payload in place. Only a changed identity retires its registration.
  const rowID = computed(() => props.id);
  effect(() => props.flight.trackRow(rowID()));
  const media = () => props.flight.media(props.id);
  const wrapsSnapshot = () => props.hasAttachments || media();
  let boundView: ViewRef | null = null;
  const bindMedia = (view: ViewRef | null) => {
    if (!view && boundView) props.flight.detach(boundView);
    boundView = view;
    if (view) props.flight.destination(props.id, view);
  };
  const capture = () => {
    const request = props.flight.capture();
    return request?.id === props.id ? request : null;
  };
  const style = () => {
    const height = props.flight.rowHeight(props.id);
    if (media()) {
      const pose = props.flight.pose();
      if (!pose) return { height, overflow: 'hidden' as const, opacity: 0, pointerEvents: 'none' as const };
      const rise = pose.progress.interpolate({ inputRange: [0, 1], outputRange: [pose.dy, 0], easing: verticalEase });
      const offset = pose.releaseOffset ?? props.flight.snapshotOffset(props.id);
      return { height, pointerEvents: 'none' as const,
        opacity: pose.progress.interpolate({ inputRange: [0, .4, 1], outputRange: [0, 1, 1] }),
        transform: [{ translateY: offset ? rise.add(offset) : rise }] };
    }
    if (height !== undefined) return { height, overflow: 'hidden' as const };
    const offset = props.flight.rowOffset(props.id);
    return offset ? { transform: [{ translateY: offset }] } : undefined;
  };
  const children = props.render(height => props.flight.measureRow(props.id, height));
  return <View accessibilityElementsHidden={media()} style={style()}>
    <If when={wrapsSnapshot()} else={children}>
      <View testID="send-row-snapshot-source" ref={media() ? bindMedia : undefined} style={{ flexShrink: 0, opacity: media() && props.flight.pose()?.snapshot ? 0 : undefined }}>{children}</View>
      <If when={capture()}>{request => {
        const flight = request();
        return <SendRowSnapshot class="absolute inset-0" style={{ pointerEvents: 'none' }} accessible={false} accessibilityElementsHidden
          onReady={size => props.flight.captured(flight, size)} onUnavailable={() => props.flight.captured(flight)} />;
      }}</If>
    </If>
  </View>;
}

export const nativeSessionUserBubbleClass = 'bg-chat-user rounded-xl px-3 py-1.5';
export const nativeSessionUserBubbleStyle = () => ({ ...nativeChatSurfaceStyle('user'), borderBottomRightRadius: 4 });
