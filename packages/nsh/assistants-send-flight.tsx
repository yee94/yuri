import { Animated, batch, cleanup, computed, createAnimatedValue, effect, keyboardFrame, nativeComponent, platform, reduceMotion, Text, View, windowSize, type AnimatedNode, type CompositeAnimation, type JSX, type ListRef, type TextStyle, type ViewRef, type ViewStyle } from 'nsh';
import { nativeChatSurfaceStyle, nativeChatTextStyle } from './appearance';
import { createStore, createTimeout } from './kit';
import {
  bottomScrollDelta,
  createSendFlightPlan,
  initialSendRowHeight,
  sendFlightDesktopLaunchTuck,
  sendFlightDetachedLayoutDeadline,
  sendFlightDuration,
  sendFlightEase,
  sendFlightEaseX,
  sendFlightLayoutDeadline,
  sendFlightOpacityDuration,
  sendFlightPreviousRowOffset,
  sendFlightScaleEase,
  sendFlightScaleMaxHeight,
  sendFlightSpringBloom,
  sendFlightSpringDeadlineFor,
  sendFlightSpringPrior,
  sendFlightSpringXFor,
  sendFlightSpringY,
  sendFlightSpringYClamped,
  sendFlightStartOpacity,
  sendFlightStartScaleX,
  sendFlightStartScaleY,
  sendFlightStatusLeadMs,
  type SendFlightSurface,
  type TranscriptViewport,
} from './send-flight-plan';

type Measurement = NonNullable<Awaited<ReturnType<ViewRef['measure']>>>;
export type NativeSendFlightSource = Promise<Measurement | null>;
type Flight = { id: string; source: NativeSendFlightSource; reserveRow: boolean; followToEnd: boolean; fromDetached: boolean; previousRows: ReadonlySet<string>; media: boolean; duration: number; customDuration: boolean; initialComposerHeight: number; viewport: { width: number; height: number }; zoom: number; plan: ReturnType<typeof createSendFlightPlan> };
// NSH zooms page positions, but bounds, List metrics and animated translations stay in layout points.
function layoutMeasurement(value: Measurement | null, zoom: number) {
  if (!value || zoom === 1) return value;
  return { ...value, pagePosition: { x: value.pagePosition.x / zoom, y: value.pagePosition.y / zoom } };
}
type ReplyFootprint = { netDelta: number; scrollDelta: number };
type FlightPose = { snapshot: boolean; translation?: ViewStyle['transform']; opacity?: AnimatedNode };
/** Row motion that owns layout changes after the send commits its footprint. */
export type NativeSendFlightFollow = { observe: (id: string, listener: (delta: number, change?: ReplyFootprint) => void) => () => void };
const flightLineHeight = (contact: boolean) => { const b = nativeChatTextStyle('user'); return contact ? (platform?.desktop ? Math.round(b.fontSize * 1.5) : b.fontSize * 1.65) : b.lineHeight ?? b.fontSize * 1.4; };

/** Metrics describe the List's measured footprint, including the reserved row and the current composer inset. */
export function createNativeSendFlight(contact: boolean, composerHeight = () => 0, follow?: NativeSendFlightFollow, metrics?: () => TranscriptViewport | null, headerBottom = () => 0, zoomFactor = () => 1) {
  const [st, setSt] = createStore({
    pending: null as Flight | null, pose: null as FlightPose | null, moving: false, committed: false, revealed: false, retainedDraft: false, statusRevealed: false,
    rowHeight: initialSendRowHeight, capture: null as Flight | null, previousRowOffset: undefined as AnimatedNode | undefined,
  });
  const timer = createTimeout(), captureTimer = createTimeout(), statusTimer = createTimeout(), mountedRows = new Map<object, string>();
  let naturalHeight = 0, transcript: (ViewRef & Partial<Pick<ListRef, 'scrollToEnd'>>) | null = null, destinationView: ViewRef | null = null;
  let measured: Flight | undefined, revealFrame: number | undefined, frame: number | undefined, animation: CompositeAnimation | undefined;
  let finishCapture: ((size?: { width: number; height: number }) => void) | undefined, unfollow: (() => void) | undefined, finishWait: (() => void) | undefined;

  const stopFrame = (id?: number) => { if (id !== undefined) cancelAnimationFrame(id); return undefined; };
  const is = (id: string) => st.pending()?.id === id;
  function cancel() {
    unfollow?.(); unfollow = undefined; st.pending()?.plan.stop();
    timer.clear(); captureTimer.clear(); statusTimer.clear(); finishCapture = undefined;
    frame = stopFrame(frame); revealFrame = stopFrame(revealFrame);
    measured = undefined; destinationView = null; naturalHeight = 0;
    animation?.stop(); animation = undefined; setSt.reset();
    finishWait?.(); finishWait = undefined;
  }
  function revealNaturally(flight: Flight) {
    if (st.pending() !== flight || st.revealed()) return;
    timer.clear(); captureTimer.clear(); statusTimer.clear(); finishCapture = undefined; frame = stopFrame(frame); flight.plan.stop();
    timer.schedule(() => { if (st.pending() === flight) cancel(); }, flight.followToEnd ? 240 : 48);
    setSt({ committed: true, rowHeight: 0, capture: null, previousRowOffset: undefined, revealed: true, statusRevealed: true });
    if (flight.followToEnd) frame = requestAnimationFrame(() => { if (st.pending() === flight && revealFrame === undefined) transcript?.scrollToEnd?.({ animated: false }); });
  }
  const startComposite = (composite: CompositeAnimation, deadline: number, onDone: () => void, onErr = onDone) => {
    animation = composite;
    timer.schedule(onDone, deadline); void composite.start().then(onDone, onErr);
  };
  const runAnim = (progress: ReturnType<typeof createAnimatedValue>, duration: number, deadline: number, onDone: () => void, onErr = onDone) => {
    startComposite(Animated.timing(progress, { toValue: 1, duration, easing: 'linear' }), deadline, onDone, onErr);
  };
  cleanup(cancel);
  effect(() => { const f = st.pending(); if (!f) return; const { width, height } = windowSize(); if (reduceMotion() || width !== f.viewport.width || height !== f.viewport.height || zoomFactor() !== f.zoom) cancel(); });

  const reserves = (id: string) => is(id) && st.pending()?.reserveRow === true;
  // A text row keeps its natural height once committed; later changes move through the row motion.
  const locksRow = (id: string) => reserves(id) && (!st.committed() || st.pending()?.media === true && !!st.rowHeight());

  const owner = {
    pending: st.pending, pose: st.pose, moving: st.moving, cancel, reserves, capture: st.capture, locksRow,
    whenSettled: () => st.pending() ? new Promise<void>(r => { finishWait = r; }) : undefined,
    captured: (flight: Flight, size?: { width: number; height: number }) => { if (st.capture() === flight) finishCapture?.(size); },
    composerInset: () => { const f = st.pending(); return f?.reserveRow && !st.committed() ? f.initialComposerHeight : composerHeight(); },
    rowHeight: (id: string) => locksRow(id) ? st.rowHeight() : undefined,
    awaitsReveal: (id: string) => is(id) && st.retainedDraft(),
    // Host admission may clear the durable draft before the native message is ready to paint.
    composerSnapshot: (draft: string, submitted: boolean, held: { id?: string; text: string } | null) => held && (!held.id || owner.awaitsReveal(held.id)) && (submitted || !draft) ? held.text : '',
    textPose: (id: string) => is(id) && !st.pending()?.media ? st.pose() : null,
    textTranslation: (id: string) => owner.textPose(id)?.translation,
    textOpacity: (id: string): AnimatedNode | undefined => owner.textPose(id)?.opacity,
    hidesPostFlightChrome: () => !!st.pending() && !st.statusRevealed(),
    textTestID: contact ? 'assistant-send-flight' : 'session-send-flight',
    rowOffset: (id: string) => st.pending()?.previousRows.has(id) ? st.previousRowOffset() : undefined,
    trackRow(id: string) {
      const key = {};
      mountedRows.set(key, id);
      return () => {
        mountedRows.delete(key);
        if (is(id) && ![...mountedRows.values()].includes(id)) {
          const flight = st.pending();
          if (flight?.fromDetached && !st.committed()) {
            destinationView = null;
            if (measured === flight) measured = undefined;
            frame = stopFrame(frame);
            return;
          }
          cancel();
        }
      };
    },
    measureRow: (id: string, height: number) => { if (reserves(id) && height > initialSendRowHeight) naturalHeight = height; },
    naturalRevealed: (id: string) => is(id) && st.revealed(),
    showingDestination: (id: string) => is(id) && st.retainedDraft() && (st.revealed() || !!st.pose()),
    hidden: is, media: (id: string) => is(id) && st.pending()?.media === true,
    hidesBubble: (id: string) => st.pending()?.media === false && is(id) && !st.pose() && !st.revealed(),
    detach: (view: ViewRef) => {
      if (destinationView !== view) return;
      const flight = st.pending();
      if (flight?.fromDetached && !st.committed()) {
        destinationView = null;
        if (measured === flight) measured = undefined;
        frame = stopFrame(frame);
        return;
      }
      cancel();
    },
    confirmReveal(id: string, node: ViewRef | null) {
      const flight = st.pending();
      if (!flight || !node || !owner.showingDestination(id) || revealFrame !== undefined) return;
      const complete = () => { if (st.revealed()) cancel(); else setSt('retainedDraft', false); };
      let anchored = false, visibleFrame = false;
      const confirm = async () => {
        if (st.pending() !== flight) return;
        const list = transcript;
        if (flight.followToEnd && st.revealed() && list) {
          const [rawRow, rawBounds] = await Promise.all([node.measure(), list.measure()]).catch(() => [null, null]);
          if (st.pending() !== flight) return;
          const row = layoutMeasurement(rawRow, flight.zoom), bounds = layoutMeasurement(rawBounds, flight.zoom);
          const top = bounds && Math.max(bounds.pagePosition.y, headerBottom()), bottom = bounds && bounds.pagePosition.y + bounds.bounds.size.height - composerHeight();
          if (!row || top === null || bottom === null || row.pagePosition.y < top || row.pagePosition.y > bottom) {
            visibleFrame = false; if (st.revealed() && !anchored && row) { anchored = true; list.scrollToEnd?.({ animated: false }); }
          } else if (visibleFrame) { revealFrame = undefined; complete(); return; }
          else visibleFrame = true;
          // Layout can report the row before the frame that presents it.
          revealFrame = requestAnimationFrame(() => void confirm()); return;
        }
        revealFrame = undefined; complete();
      };
      revealFrame = requestAnimationFrame(() => void confirm());
    },
    transcriptRef(value: typeof transcript) { transcript = value; const f = st.pending(); if (value && f && destinationView) owner.destination(f.id, destinationView); },
    begin(id: string, source: NativeSendFlightSource, options: { sourceInset?: number; reserveRow?: boolean; media?: boolean; requireUpward?: boolean; followToEnd?: boolean; fromDetached?: boolean; duration?: number } = {}) {
      cancel(); if (reduceMotion()) return;
      const { sourceInset = 0, reserveRow = false, media = false, requireUpward = !media && !reserveRow, followToEnd = false, fromDetached = false, duration = sendFlightDuration } = options;
      const customDuration = options.duration !== undefined && options.duration !== sendFlightDuration;
      const previousRows = new Set(reserveRow ? mountedRows.values() : []); previousRows.delete(id);
      const initialComposerHeight = composerHeight();
      const desktop = platform?.desktop === true;
      const plan = createSendFlightPlan({ composerHeight: initialComposerHeight, reserveRow, sourceInset, media, capture: media && (platform.os === 'ios' || platform.os === 'android'), requireUpward, alignStartX: desktop, tailOutset: contact ? 8 : undefined, textPadding: media ? { x: 0, y: 0 } : contact ? (desktop ? { x: 12, y: 6 } : { x: 10, y: 5 }) : { x: 12, y: 6 }, lineHeight: media ? undefined : flightLineHeight(contact) });
      const flight: Flight = { id, source, reserveRow, followToEnd, fromDetached, previousRows, media, duration, customDuration, initialComposerHeight, viewport: windowSize(), zoom: zoomFactor(), plan };
      setSt({ pending: flight, retainedDraft: true });
      timer.schedule(() => revealNaturally(flight), fromDetached ? sendFlightDetachedLayoutDeadline : sendFlightLayoutDeadline);
    },
    destination(id: string, view: ViewRef) {
      const flight = st.pending(), list = transcript;
      if (!flight || flight.id !== id || st.revealed()) return;
      destinationView = view;
      if (flight === measured || !list) return;
      measured = flight;
      let snapshotLanding: { viewport?: TranscriptViewport; composerHeight: number } | undefined, snapshotNetDelta = 0, detachedSettleFrames = 0;
      const surface = ({ pagePosition, bounds: { size } }: Measurement): SendFlightSurface => {
        const top = Math.max(pagePosition.y, headerBottom()), listBottom = pagePosition.y + size.height, composer = composerHeight(), bottom = listBottom - composer, kbTop = windowSize().height - keyboardFrame().height;
        const launchBottom = platform?.desktop === true && composer > 0
          ? Math.min(listBottom, bottom + sendFlightDesktopLaunchTuck)
          : Math.max(bottom, composer > 0 ? Math.min(listBottom, kbTop) : kbTop);
        return { x: pagePosition.x, y: top, width: size.width, height: bottom - top, launchBottom };
      };
      const finish = () => { if (st.pending() === flight) cancel(); };
      const land = () => {
        const current = st.pose();
        if (st.pending() !== flight || !current) return;
        if (!current.snapshot || !snapshotLanding) { finish(); return; }
        const vp = snapshotLanding.viewport, estimated = vp && { ...vp, contentHeight: vp.contentHeight + snapshotNetDelta + composerHeight() - snapshotLanding.composerHeight };
        const correction = flight.plan.finish(naturalHeight, metrics?.() ?? estimated);
        if (correction === undefined) return;
        timer.clear(); if (!correction) { finish(); return; }
        const progress = createAnimatedValue(0);
        // The outgoing row already landed inside the viewport. Only earlier rows borrow the footprint correction.
        setSt({ capture: null, pose: { snapshot: false }, rowHeight: naturalHeight, previousRowOffset: progress.interpolate({ inputRange: [0, 1], outputRange: [correction, 0], easing: sendFlightEase }) });
        runAnim(progress, 120, 320, finish);
      };
      const stillActive = () => st.pending() === flight && !st.revealed();
      const measurePair = async () => {
        const [target, bounds] = await Promise.all([(destinationView ?? view).measure(), list.measure()]);
        return [layoutMeasurement(target, flight.zoom), layoutMeasurement(bounds, flight.zoom)] as const;
      };
      const aim = async () => {
        const source = layoutMeasurement(await flight.source, flight.zoom);
        if (!stillActive()) return;
        if (!source) { revealNaturally(flight); return; }
        const viewport = metrics?.();
        if (flight.reserveRow && (!naturalHeight || metrics && !viewport)) { frame = requestAnimationFrame(sample); return; }
        const [target, bounds] = await measurePair();
        if (!stillActive()) return;
        if (!target || !bounds) { frame = requestAnimationFrame(sample); return; }
        const origin = { ...source.pagePosition, ...source.bounds.size };
        const currentSurface = surface(bounds);
        const vp = metrics?.() ?? viewport;
        const projectedDelta = flight.reserveRow
          ? naturalHeight - initialSendRowHeight + composerHeight() - flight.initialComposerHeight
          : 0;
        const projectedDisplacement = flight.reserveRow ? bottomScrollDelta(projectedDelta, vp) : 0;
        const projectedBottom = target.pagePosition.y - projectedDisplacement + target.bounds.size.height;
        if (flight.followToEnd && projectedBottom > currentSurface.y + currentSurface.height + 1) {
          detachedSettleFrames = 0;
          if (flight.fromDetached) list.scrollToEnd?.({ animated: false });
          frame = requestAnimationFrame(sample); return;
        }
        // After an instant jump from older history, wait 3 rAFs (~30-50ms) once the outgoing row
        // enters the bottom surface so newly mounted bottom rows finish measuring/painting and the
        // jump + takeoff read as two crisp beats instead of getting swallowed by the jump paint.
        if (flight.fromDetached && detachedSettleFrames < 3) {
          detachedSettleFrames += 1;
          frame = requestAnimationFrame(sample); return;
        }
        if (flight.fromDetached && flight.reserveRow) {
          const nextPrev = new Set(mountedRows.values());
          nextPrev.delete(flight.id);
          flight.previousRows = nextPrev;
        }
        const decision = flight.plan.measure(origin, { target: { ...target.pagePosition, ...target.bounds.size }, composerHeight: composerHeight(), rowHeight: naturalHeight, viewport: vp, surface: currentSurface });
        if (decision.kind === 'wait') { frame = requestAnimationFrame(sample); return; }
        if (decision.kind === 'reveal') { revealNaturally(flight); return; }
        if (decision.kind === 'capture') {
          timer.schedule(() => revealNaturally(flight), sendFlightLayoutDeadline);
          finishCapture = size => { if (st.pending() !== flight || !flight.plan.captureFinished(size)) return; captureTimer.clear(); finishCapture = undefined; if (!size) setSt('capture', null); frame = requestAnimationFrame(sample); };
          captureTimer.schedule(() => finishCapture?.(), 90); setSt('capture', flight); return;
        }
        if (decision.kind !== 'animate') return;
        const { displacement, rowHeight: fullHeight, ...landing } = decision.landing;
        const canSpring = !flight.customDuration && typeof Animated.spring === 'function' && typeof Animated.parallel === 'function';
        const progress = createAnimatedValue(0);
        const priorProgress = canSpring ? createAnimatedValue(0) : progress;
        const moveTiming = (from: number, easing = sendFlightEase) => progress.interpolate({ inputRange: [0, 1], outputRange: [from, 0], easing });
        const movePrior = (from: number) => canSpring
          ? priorProgress.interpolate({ inputRange: [0, 1], outputRange: [from, 0], extrapolateLeft: 'clamp', extrapolateRight: 'extend' })
          : moveTiming(from);
        const snapshot = st.capture() === flight, priorOffset = sendFlightPreviousRowOffset(displacement, landing.dy);
        batch(() => {
          if (snapshot) { snapshotLanding = landing; if (flight.reserveRow && follow) unfollow = follow.observe(flight.id, (_, c) => { snapshotNetDelta += c?.netDelta ?? 0; }); }
          if (flight.reserveRow) {
            // Commit the footprint once and visually compensate only rows already on screen.
            if (priorOffset) setSt('previousRowOffset', movePrior(priorOffset));
            if (flight.media) setSt('rowHeight', fullHeight);
          }
          setSt('committed', true);
        });
        // Native List applies its own end anchoring when the reserved height is released.
        // Measure after that commit so take-off never assumes the projected coordinates are already on screen.
        let [pos, committedBounds] = flight.reserveRow || flight.media ? await measurePair() : [target, bounds];
        if (!stillActive()) return;
        if (!pos || !committedBounds || transcript !== list) { revealNaturally(flight); return; }
        let committedSurface = surface(committedBounds);
        let { dx, dy } = flight.plan.flightOffset(origin, { ...pos.pagePosition, ...pos.bounds.size, height: snapshot ? landing.height : pos.bounds.size.height }, committedSurface);
        // After a detached jump or row expansion, native follow_end can need 1-2 frames to pin the
        // expanded row above the composer; wait for it to enter the surface instead of aborting with dx=0, dy=0.
        for (let retries = 0; flight.followToEnd && !dx && !dy && retries < 4; retries++) {
          const posBottom = pos.pagePosition.y + (snapshot ? landing.height : pos.bounds.size.height);
          if (posBottom <= committedSurface.y + committedSurface.height) break;
          if (retries === 0) list.scrollToEnd?.({ animated: false });
          await new Promise<void>(resolve => { frame = requestAnimationFrame(() => { frame = undefined; resolve(); }); });
          if (!stillActive()) return;
          [pos, committedBounds] = await measurePair();
          if (!stillActive()) return;
          if (!pos || !committedBounds || transcript !== list) { revealNaturally(flight); return; }
          committedSurface = surface(committedBounds);
          ({ dx, dy } = flight.plan.flightOffset(origin, { ...pos.pagePosition, ...pos.bounds.size, height: snapshot ? landing.height : pos.bounds.size.height }, committedSurface));
        }
        if (flight.media && dy <= 0) { revealNaturally(flight); return; }
        const nextPrior = sendFlightPreviousRowOffset(priorOffset, dy);
        const allowBounceY = !flight.media && dy > 0 && dy <= 360 && pos.pagePosition.y - committedSurface.y >= 12;
        const bloomEligible = !flight.media && (dx !== 0 || dy !== 0) && pos.bounds.size.height <= sendFlightScaleMaxHeight;
        const animations: CompositeAnimation[] = [];
        let opacityNode: AnimatedNode | undefined;
        let translation: ViewStyle['transform'];

        if (canSpring) {
          const springYConfig = allowBounceY ? sendFlightSpringY : sendFlightSpringYClamped;
          if (flight.media) {
            translation = [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [dy, 0], extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }) }];
            animations.push(Animated.spring(progress, { toValue: 1, ...sendFlightSpringYClamped }));
          } else {
            const textTranslation: NonNullable<ViewStyle['transform']> = [];
            if (dx) {
              const progressX = createAnimatedValue(0);
              textTranslation.push({ translateX: progressX.interpolate({ inputRange: [0, 1], outputRange: [dx, 0], extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }) });
              animations.push(Animated.spring(progressX, { toValue: 1, ...sendFlightSpringXFor(Math.abs(dx)) }));
            }
            if (dy) {
              textTranslation.push({ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [dy, 0], extrapolateLeft: 'clamp', extrapolateRight: allowBounceY ? 'extend' : 'clamp' }) });
              animations.push(Animated.spring(progress, { toValue: 1, ...springYConfig }));
            }
            if (bloomEligible) {
              const bloom = createAnimatedValue(0);
              textTranslation.push(
                { scaleX: bloom.interpolate({ inputRange: [0, 1], outputRange: [sendFlightStartScaleX, 1], extrapolateLeft: 'clamp', extrapolateRight: 'extend' }) },
                { scaleY: bloom.interpolate({ inputRange: [0, 1], outputRange: [sendFlightStartScaleY, 1], extrapolateLeft: 'clamp', extrapolateRight: 'extend' }) },
              );
              animations.push(Animated.spring(bloom, { toValue: 1, ...sendFlightSpringBloom }));
            }
            if (dx || dy) {
              const opVal = createAnimatedValue(sendFlightStartOpacity);
              opacityNode = opVal;
              animations.push(Animated.timing(opVal, { toValue: 1, duration: sendFlightOpacityDuration, easing: 'easeOut' }));
            }
            translation = textTranslation.length ? textTranslation : undefined;
          }
          if (nextPrior) {
            animations.push(Animated.spring(priorProgress, { toValue: 1, ...sendFlightSpringPrior }));
          }
        } else {
          const textTranslation: NonNullable<ViewStyle['transform']> = [];
          if (dx) textTranslation.push({ translateX: moveTiming(dx, sendFlightEaseX) });
          if (dy) textTranslation.push({ translateY: moveTiming(dy, sendFlightEase) });
          if (bloomEligible) {
            textTranslation.push(
              { scaleX: progress.interpolate({ inputRange: [0, 1], outputRange: [sendFlightStartScaleX, 1], easing: sendFlightScaleEase }) },
              { scaleY: progress.interpolate({ inputRange: [0, 1], outputRange: [sendFlightStartScaleY, 1], easing: sendFlightScaleEase }) },
            );
          }
          if (!flight.media && (dx || dy)) {
            opacityNode = progress.interpolate({ inputRange: [0, 0.25, 1], outputRange: [sendFlightStartOpacity, 1, 1], easing: 'easeOut' });
          }
          translation = flight.media ? [{ translateY: moveTiming(dy) }] : textTranslation.length ? textTranslation : undefined;
        }

        timer.clear();
        batch(() => {
          setSt({
            ...(nextPrior !== priorOffset ? { previousRowOffset: nextPrior ? movePrior(nextPrior) : undefined } : {}),
            pose: { snapshot, translation, opacity: opacityNode },
            moving: true,
          });
        });
        if (st.pending() !== flight) return;
        statusTimer.schedule(() => { if (st.pending() === flight) setSt('statusRevealed', true); }, Math.min(sendFlightStatusLeadMs, Math.round(flight.duration * 0.6)));
        if (canSpring && animations.length > 0) {
          startComposite(Animated.parallel(animations), sendFlightSpringDeadlineFor(Math.abs(dx)), land, finish);
        } else {
          runAnim(progress, flight.duration, flight.duration + 180, land, finish);
        }
      };
      const sample = () => { void aim().catch(() => revealNaturally(flight)); };
      sample();
    },
  };
  return owner;
}

const SendRowSnapshot = nativeComponent<Record<never, never>, { ready: { width: number; height: number }; unavailable: Record<never, never> }>('yuri.chat.sendRowSnapshot', { props: [], events: ['ready', 'unavailable'] });

export function NativeSendFlightRow(props: { flight: ReturnType<typeof createNativeSendFlight>; id: string; hasAttachments?: boolean; render: (measure: (height: number) => void) => JSX.Element }) {
  // Host echoes replace the row payload in place. Only a changed identity retires its registration.
  const rowID = computed(() => props.id);
  effect(() => props.flight.trackRow(rowID()));
  const media = () => props.flight.media(props.id), natural = () => props.flight.naturalRevealed(props.id), wrapsSnapshot = () => props.hasAttachments || media();
  let revealMarker: ViewRef | null = null, boundView: ViewRef | null = null;
  const bindMedia = (view: ViewRef | null) => { if (!view && boundView) props.flight.detach(boundView); boundView = view; if (view) props.flight.destination(props.id, view); };
  const capture = () => { const req = props.flight.capture(); return req?.id === props.id ? req : null; };
  const style = () => {
    const height = props.flight.rowHeight(props.id);
    if (natural()) return undefined;
    if (media()) { const p = props.flight.pose(); return p ? { height, pointerEvents: 'none' as const, transform: p.translation } : { height, overflow: 'hidden' as const, opacity: 0, pointerEvents: 'none' as const }; }
    if (height !== undefined) return { height, opacity: 0, pointerEvents: 'none' as const };
    if (props.flight.textPose(props.id)) return { pointerEvents: 'none' as const };
    const offset = props.flight.rowOffset(props.id);
    return offset ? { transform: [{ translateY: offset }] } : undefined;
  };
  const children = props.render(h => props.flight.measureRow(props.id, h));
  return <View testID={props.flight.textPose(props.id) ? props.flight.textTestID : undefined} accessibilityElementsHidden={media() && !natural() || props.flight.hidesBubble(props.id)} style={style()}>
    <If when={props.flight.showingDestination(props.id)}><View ref={n => { revealMarker = n; }} onLayout={() => props.flight.confirmReveal(props.id, revealMarker)} accessible={false} style={{ position: 'absolute', bottom: 0, width: 1, height: 1, pointerEvents: 'none' }} /></If>
    <If when={wrapsSnapshot()} else={children}>
      <View testID="send-row-snapshot-source" ref={media() ? bindMedia : undefined} style={{ flexShrink: 0, opacity: media() && props.flight.pose()?.snapshot ? 0 : undefined }}>{children}</View>
      <If when={capture()}>{req => { const f = req(); return <SendRowSnapshot class="absolute inset-0" style={{ pointerEvents: 'none' }} accessible={false} accessibilityElementsHidden onReady={s => props.flight.captured(f, s)} onUnavailable={() => props.flight.captured(f)} />; }}</If>
    </If>
  </View>;
}

export function NativeSubmittedComposerText(props: { text?: string; multiline?: boolean; textStyle?: TextStyle; paddingVertical?: number; paddingHorizontal?: number; justifyContent?: ViewStyle['justifyContent'] }) {
  return <If when={!!props.text}><View class="absolute inset-0 overflow-hidden" accessible={false} accessibilityElementsHidden style={{ pointerEvents: 'none', justifyContent: props.justifyContent ?? (props.multiline ? 'flex-end' : 'center'), paddingVertical: props.paddingVertical ?? (props.multiline ? 10 : 0), ...(props.paddingHorizontal !== undefined ? { paddingHorizontal: props.paddingHorizontal } : {}) }}><Text class="text-foreground" style={{ ...(props.textStyle ?? nativeChatTextStyle('composer')), flexShrink: 0, numberOfLines: props.multiline ? undefined : 1 }}>{props.text}</Text></View></If>;
}

export const nativeSessionUserBubbleClass = 'bg-chat-user rounded-xl px-3 py-1.5';
export const nativeSessionUserBubbleStyle = () => ({ ...nativeChatSurfaceStyle('user'), borderBottomRightRadius: 4 });
