import { Animated, batch, cleanup, computed, createAnimatedValue, effect, keyboardFrame, nativeComponent, platform, reduceMotion, signal, Text, View, windowSize, type AnimatedNode, type CompositeAnimation, type JSX, type ListRef, type TextStyle, type ViewRef, type ViewStyle } from 'nsh';
import { nativeChatSurfaceStyle, nativeChatTextStyle } from './appearance';
import { createSendFlightPlan, initialSendRowHeight, sendFlightDuration, sendFlightEase, sendFlightLayoutDeadline, sendFlightPreviousRowOffset, type SendFlightSurface, type TranscriptViewport } from './send-flight-plan';

type Measurement = NonNullable<Awaited<ReturnType<ViewRef['measure']>>>;
export type NativeSendFlightSource = Promise<Measurement | null>;
type Flight = { id: string; source: NativeSendFlightSource; reserveRow: boolean; followToEnd: boolean; previousRows: ReadonlySet<string>; media: boolean; initialComposerHeight: number; viewport: { width: number; height: number }; plan: ReturnType<typeof createSendFlightPlan> };
type ReplyFootprint = { netDelta: number; scrollDelta: number };
type FlightPose = { snapshot: boolean; translation?: ViewStyle['transform'] };
/** Row motion that owns layout changes after the send commits its footprint. */
export type NativeSendFlightFollow = { observe: (id: string, listener: (delta: number, change?: ReplyFootprint) => void) => () => void };
const flightLineHeight = (contact: boolean) => {
  const body = nativeChatTextStyle('user');
  return contact ? body.fontSize * 1.65 : body.lineHeight ?? body.fontSize * 1.4;
};

/** Metrics describe the List's measured footprint, including the reserved row and the current composer inset. */
export function createNativeSendFlight(contact: boolean, composerHeight = () => 0, follow?: NativeSendFlightFollow, metrics?: () => TranscriptViewport | null, headerBottom = () => 0) {
  const pending = signal<Flight | null>(null);
  const pose = signal<FlightPose | null>(null);
  const moving = signal(false);
  const committed = signal(false);
  const revealed = signal(false);
  const retainedDraft = signal(false);
  const rowHeight = signal(initialSendRowHeight);
  const capture = signal<Flight | null>(null);
  const previousRowOffset = signal<AnimatedNode | undefined>(undefined);
  const mountedRows = new Map<object, string>();
  let naturalHeight = 0;
  let transcript: (ViewRef & Partial<Pick<ListRef, 'scrollToEnd'>>) | null = null;
  let destinationView: ViewRef | null = null;
  let measured: Flight | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let captureTimer: ReturnType<typeof setTimeout> | undefined;
  let revealFrame: number | undefined;
  let finishCapture: ((size?: { width: number; height: number }) => void) | undefined;
  let frame: number | undefined;
  let animation: CompositeAnimation | undefined;
  let unfollow: (() => void) | undefined;
  let finishWait: (() => void) | undefined;
  function cancel() {
    unfollow?.();
    unfollow = undefined;
    pending()?.plan.stop();
    clearTimeout(timer);
    clearTimeout(captureTimer);
    finishCapture = undefined;
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (revealFrame !== undefined) cancelAnimationFrame(revealFrame);
    revealFrame = undefined;
    frame = undefined;
    measured = undefined;
    destinationView = null;
    naturalHeight = 0;
    animation?.stop();
    animation = undefined;
    batch(() => { pending.set(null); capture.set(null); pose.set(null); moving.set(false); committed.set(false); revealed.set(false); retainedDraft.set(false); rowHeight.set(initialSendRowHeight); previousRowOffset.set(undefined); });
    finishWait?.();
    finishWait = undefined;
  }
  function revealNaturally(flight: Flight) {
    if (pending() !== flight || revealed()) return;
    clearTimeout(timer);
    clearTimeout(captureTimer);
    finishCapture = undefined;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    flight.plan.stop();
    timer = setTimeout(() => { if (pending() === flight) cancel(); }, flight.followToEnd ? 240 : 48);
    batch(() => { committed.set(true); rowHeight.set(0); capture.set(null); previousRowOffset.set(undefined); revealed.set(true); });
    if (flight.followToEnd) frame = requestAnimationFrame(() => {
      if (pending() === flight && revealFrame === undefined) transcript?.scrollToEnd?.({ animated: false });
    });
  }
  cleanup(cancel);
  effect(() => {
    const flight = pending();
    if (!flight) return;
    const { width, height } = windowSize();
    if (reduceMotion() || width !== flight.viewport.width || height !== flight.viewport.height) cancel();
  });
  const reserves = (id: string) => pending()?.id === id && pending()?.reserveRow === true;
  const unpainted = (id: string) => pending()?.id === id && !pose() && !revealed();
  // A text row keeps its natural height once committed; later changes move through the row motion.
  const locksRow = (id: string) => reserves(id) && (!committed() || pending()?.media === true && !!rowHeight());
  const owner = { pending, pose, moving, cancel, reserves, capture,
    whenSettled() {
      if (pending()) return new Promise<void>(resolve => { finishWait = resolve; });
    },
    captured(flight: Flight, size?: { width: number; height: number }) {
      if (capture() === flight) finishCapture?.(size);
    },
    composerInset: () => {
      const flight = pending();
      return flight?.reserveRow && !committed() ? flight.initialComposerHeight : composerHeight();
    },
    rowHeight: (id: string) => locksRow(id) ? rowHeight() : undefined,
    locksRow,
    awaitsReveal: (id: string) => pending()?.id === id && retainedDraft(),
    composerSnapshot(draft: string, submitted: boolean, held: { id?: string; text: string } | null) {
      // Host admission may clear the durable draft before the native message is ready to paint.
      if (held && (!held.id || owner.awaitsReveal(held.id)) && (submitted || !draft)) return held.text;
      return '';
    },
    textPose(id: string) { return pending()?.id === id && !pending()?.media ? pose() : null; },
    textTranslation(id: string) { return owner.textPose(id)?.translation; },
    textTestID: contact ? 'assistant-send-flight' : 'session-send-flight',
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
    naturalRevealed: (id: string) => pending()?.id === id && revealed(),
    showingDestination: (id: string) => pending()?.id === id && retainedDraft() && (revealed() || !!pose()),
    confirmReveal(id: string, node: ViewRef | null) {
      const flight = pending();
      if (!flight || !node || !owner.showingDestination(id) || revealFrame !== undefined) return;
      const complete = () => {
        if (revealed()) cancel();
        else retainedDraft.set(false);
      };
      let anchored = false;
      let visibleFrame = false;
      const confirm = async () => {
        if (pending() !== flight) return;
        const list = transcript;
        if (flight.followToEnd && revealed() && list) {
          const [row, bounds] = await Promise.all([node.measure(), list.measure()]).catch(() => [null, null]);
          if (pending() !== flight) return;
          const top = bounds && Math.max(bounds.pagePosition.y, headerBottom());
          const bottom = bounds && bounds.pagePosition.y + bounds.bounds.size.height - composerHeight();
          if (!row || top === null || bottom === null || row.pagePosition.y < top || row.pagePosition.y > bottom) {
            visibleFrame = false;
            if (revealed() && !anchored && row) { anchored = true; list.scrollToEnd?.({ animated: false }); }
          } else if (visibleFrame) {
            revealFrame = undefined;
            complete();
            return;
          } else {
            visibleFrame = true;
          }
          // Layout can report the row before the frame that presents it.
          revealFrame = requestAnimationFrame(() => void confirm());
          return;
        }
        revealFrame = undefined;
        complete();
      };
      revealFrame = requestAnimationFrame(() => void confirm());
    },
    transcriptRef(value: typeof transcript) {
      transcript = value;
      const flight = pending();
      if (value && flight && destinationView) owner.destination(flight.id, destinationView);
    },
    begin(id: string, source: NativeSendFlightSource, options: { sourceInset?: number; reserveRow?: boolean; media?: boolean; requireUpward?: boolean; followToEnd?: boolean } = {}) {
      cancel();
      if (reduceMotion()) return;
      const { sourceInset = 0, reserveRow = false, media = false, requireUpward = !media && !reserveRow, followToEnd = false } = options;
      const previousRows = new Set(reserveRow ? mountedRows.values() : []);
      previousRows.delete(id);
      const initialComposerHeight = composerHeight();
      const plan = createSendFlightPlan({ composerHeight: initialComposerHeight, reserveRow, sourceInset, media,
        capture: media && (platform.os === 'ios' || platform.os === 'android'),
        requireUpward, tailOutset: contact ? 8 : undefined,
        textPadding: media ? { x: 0, y: 0 } : contact ? { x: 10, y: 5 } : { x: 12, y: 6 }, lineHeight: media ? undefined : flightLineHeight(contact) });
      const flight = { id, source, reserveRow, followToEnd, previousRows, media, initialComposerHeight, viewport: windowSize(), plan };
      batch(() => { pending.set(flight); retainedDraft.set(true); });
      timer = setTimeout(() => revealNaturally(flight), sendFlightLayoutDeadline);
    },
    hidden: (id: string) => pending()?.id === id,
    media: (id: string) => pending()?.id === id && pending()?.media === true,
    hidesBubble: (id: string) => pending()?.media === false && unpainted(id),
    detach(view: ViewRef) { if (destinationView === view) cancel(); },
    destination(id: string, view: ViewRef) {
      const flight = pending();
      const list = transcript;
      if (!flight || flight.id !== id || revealed()) return;
      destinationView = view;
      if (flight === measured) return;
      if (!list) return;
      measured = flight;
      let snapshotLanding: { viewport?: TranscriptViewport; composerHeight: number } | undefined;
      let snapshotNetDelta = 0;
      const aim = async () => {
        const source = await flight.source;
        if (pending() !== flight || revealed()) return;
        if (!source) { revealNaturally(flight); return; }
        const viewport = metrics?.();
        if (flight.reserveRow && (!naturalHeight || metrics && !viewport)) { frame = requestAnimationFrame(sample); return; }
        const [target, bounds] = await Promise.all([(destinationView ?? view).measure(), list.measure()]);
        if (pending() !== flight || revealed()) return;
        if (!target || !bounds) { frame = requestAnimationFrame(sample); return; }
        const origin = { ...source.pagePosition, ...source.bounds.size };
        const surface = ({ pagePosition, bounds: { size } }: Measurement): SendFlightSurface => {
          const top = Math.max(pagePosition.y, headerBottom());
          const listBottom = pagePosition.y + size.height;
          const composer = composerHeight();
          const bottom = listBottom - composer;
          const keyboardTop = windowSize().height - keyboardFrame().height;
          const launchBottom = Math.max(bottom, composer > 0 ? Math.min(listBottom, keyboardTop) : keyboardTop);
          return { x: pagePosition.x, y: top, width: size.width, height: bottom - top, launchBottom };
        };
        const decision = flight.plan.measure(origin, {
          target: { ...target.pagePosition, ...target.bounds.size }, composerHeight: composerHeight(), rowHeight: naturalHeight,
          viewport: metrics?.() ?? viewport, surface: surface(bounds),
        });
        if (decision.kind === 'wait') { frame = requestAnimationFrame(sample); return; }
        if (decision.kind === 'reveal') { revealNaturally(flight); return; }
        if (decision.kind === 'capture') {
          clearTimeout(timer);
          timer = setTimeout(() => revealNaturally(flight), sendFlightLayoutDeadline);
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
        const move = (from: number) => progress.interpolate({ inputRange: [0, 1], outputRange: [from, 0], easing: sendFlightEase });
        const snapshot = capture() === flight;
        const priorOffset = sendFlightPreviousRowOffset(displacement, landing.dy);
        batch(() => {
          if (snapshot) {
            snapshotLanding = landing;
            if (flight.reserveRow && follow) unfollow = follow.observe(flight.id, (_, change) => { snapshotNetDelta += change?.netDelta ?? 0; });
          }
          if (flight.reserveRow) {
            // Commit the footprint once and visually compensate only rows already on screen.
            if (priorOffset) previousRowOffset.set(move(priorOffset));
            if (flight.media) rowHeight.set(fullHeight);
          }
          committed.set(true);
        });
        // Native List applies its own end anchoring when the reserved height is released.
        // Measure after that commit so take-off never assumes the projected coordinates are already on screen.
        const [position, committedBounds] = flight.reserveRow || flight.media
          ? await Promise.all([(destinationView ?? view).measure(), list.measure()])
          : [target, bounds];
        if (pending() !== flight || revealed()) return;
        if (!position || !committedBounds || transcript !== list) { revealNaturally(flight); return; }
        const { dx, dy } = flight.plan.flightOffset(origin, { ...position.pagePosition, ...position.bounds.size,
          height: snapshot ? landing.height : position.bounds.size.height }, surface(committedBounds));
        if (flight.media && dy <= 0) { revealNaturally(flight); return; }
        const nextPriorOffset = sendFlightPreviousRowOffset(priorOffset, dy);
        batch(() => {
          if (nextPriorOffset !== priorOffset) previousRowOffset.set(nextPriorOffset ? move(nextPriorOffset) : undefined);
          pose.set({ snapshot, translation: flight.media ? [{ translateY: move(dy) }]
            : dx || dy ? [{ translateX: move(dx) }, { translateY: move(dy) }] : undefined });
        });
        function start() {
          if (pending() !== flight) return;
          clearTimeout(timer);
          moving.set(true);
          animation = Animated.timing(progress, { toValue: 1, duration: sendFlightDuration, easing: 'linear' });
          timer = setTimeout(land, sendFlightDuration + 150);
          void animation.start().then(land, finish);
        }
        start();
      };
      function finish() { if (pending() === flight) cancel(); }
      const land = () => {
        const current = pose();
        if (pending() !== flight || !current) return;
        if (!current.snapshot || !snapshotLanding) { finish(); return; }
        const viewport = snapshotLanding.viewport;
        const estimated = viewport && { ...viewport,
          contentHeight: viewport.contentHeight + snapshotNetDelta + composerHeight() - snapshotLanding.composerHeight };
        const correction = flight.plan.finish(naturalHeight, metrics?.() ?? estimated);
        if (correction === undefined) return;
        clearTimeout(timer);
        if (!correction) { finish(); return; }
        const progress = createAnimatedValue(0);
        const releaseOffset = progress.interpolate({ inputRange: [0, 1], outputRange: [correction, 0], easing: sendFlightEase });
        batch(() => {
          capture.set(null);
          // The outgoing row already landed inside the viewport. Only earlier rows borrow the footprint correction.
          pose.set({ snapshot: false });
          rowHeight.set(naturalHeight);
          previousRowOffset.set(releaseOffset);
        });
        animation = Animated.timing(progress, { toValue: 1, duration: 70, easing: 'linear' });
        timer = setTimeout(finish, 300);
        void animation.start().then(finish, finish);
      };
      const sample = () => { void aim().catch(() => revealNaturally(flight)); };
      sample();
    },
  };
  return owner;
}

const SendRowSnapshot = nativeComponent<Record<never, never>, { ready: { width: number; height: number }; unavailable: Record<never, never> }>(
  'yuri.chat.sendRowSnapshot', { props: [], events: ['ready', 'unavailable'] },
);

export function NativeSendFlightRow(props: { flight: ReturnType<typeof createNativeSendFlight>; id: string; hasAttachments?: boolean; render: (measure: (height: number) => void) => JSX.Element }) {
  // Host echoes replace the row payload in place. Only a changed identity retires its registration.
  const rowID = computed(() => props.id);
  effect(() => props.flight.trackRow(rowID()));
  const media = () => props.flight.media(props.id);
  const natural = () => props.flight.naturalRevealed(props.id);
  const wrapsSnapshot = () => props.hasAttachments || media();
  let revealMarker: ViewRef | null = null;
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
    if (natural()) return undefined;
    if (media()) {
      const pose = props.flight.pose();
      if (!pose) return { height, overflow: 'hidden' as const, opacity: 0, pointerEvents: 'none' as const };
      return { height, pointerEvents: 'none' as const, transform: pose.translation };
    }
    if (height !== undefined) return { height, opacity: 0, pointerEvents: 'none' as const };
    const text = props.flight.textPose(props.id);
    if (text) return { pointerEvents: 'none' as const };
    const offset = props.flight.rowOffset(props.id);
    return offset ? { transform: [{ translateY: offset }] } : undefined;
  };
  const children = props.render(height => props.flight.measureRow(props.id, height));
  return <View testID={props.flight.textPose(props.id) ? props.flight.textTestID : undefined}
    accessibilityElementsHidden={media() && !natural() || props.flight.hidesBubble(props.id)} style={style()}>
    <If when={props.flight.showingDestination(props.id)}><View ref={node => { revealMarker = node; }}
      onLayout={() => props.flight.confirmReveal(props.id, revealMarker)} accessible={false}
      style={{ position: 'absolute', bottom: 0, width: 1, height: 1, pointerEvents: 'none' }} /></If>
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

export function NativeSubmittedComposerText(props: { text?: string; multiline?: boolean; textStyle?: TextStyle }) {
  return <If when={!!props.text}>
    <View class="absolute inset-0 overflow-hidden" accessible={false} accessibilityElementsHidden
      style={{ pointerEvents: 'none', justifyContent: props.multiline ? 'flex-end' : 'center', paddingVertical: props.multiline ? 10 : 0 }}>
      <Text class="text-foreground"
        style={{ ...(props.textStyle ?? nativeChatTextStyle('composer')), flexShrink: 0, numberOfLines: props.multiline ? undefined : 1 }}>
        {props.text}
      </Text>
    </View>
  </If>;
}

export const nativeSessionUserBubbleClass = 'bg-chat-user rounded-xl px-3 py-1.5';
export const nativeSessionUserBubbleStyle = () => ({ ...nativeChatSurfaceStyle('user'), borderBottomRightRadius: 4 });
