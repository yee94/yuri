import { Animated, batch, cleanup, computed, createAnimatedValue, effect, keyboardFrame, nativeComponent, platform, reduceMotion, Text, View, windowSize, type AnimatedNode, type CompositeAnimation, type JSX, type ListRef, type TextStyle, type ViewRef, type ViewStyle } from 'nsh';
import { nativeChatSurfaceStyle, nativeChatTextStyle } from './appearance';
import { createStore, createTimeout } from './kit';
import { createSendFlightPlan, initialSendRowHeight, sendFlightDuration, sendFlightEase, sendFlightLayoutDeadline, sendFlightPreviousRowOffset, type SendFlightSurface, type TranscriptViewport } from './send-flight-plan';

type Measurement = NonNullable<Awaited<ReturnType<ViewRef['measure']>>>;
export type NativeSendFlightSource = Promise<Measurement | null>;
type Flight = { id: string; source: NativeSendFlightSource; reserveRow: boolean; followToEnd: boolean; previousRows: ReadonlySet<string>; media: boolean; duration: number; initialComposerHeight: number; viewport: { width: number; height: number }; plan: ReturnType<typeof createSendFlightPlan> };
type ReplyFootprint = { netDelta: number; scrollDelta: number };
type FlightPose = { snapshot: boolean; translation?: ViewStyle['transform'] };
/** Row motion that owns layout changes after the send commits its footprint. */
export type NativeSendFlightFollow = { observe: (id: string, listener: (delta: number, change?: ReplyFootprint) => void) => () => void };
const flightLineHeight = (contact: boolean) => { const b = nativeChatTextStyle('user'); return contact ? (platform?.desktop ? Math.round(b.fontSize * 1.5) : b.fontSize * 1.65) : b.lineHeight ?? b.fontSize * 1.4; };

/** Metrics describe the List's measured footprint, including the reserved row and the current composer inset. */
export function createNativeSendFlight(contact: boolean, composerHeight = () => 0, follow?: NativeSendFlightFollow, metrics?: () => TranscriptViewport | null, headerBottom = () => 0) {
  const [st, setSt] = createStore({
    pending: null as Flight | null, pose: null as FlightPose | null, moving: false, committed: false, revealed: false, retainedDraft: false,
    rowHeight: initialSendRowHeight, capture: null as Flight | null, previousRowOffset: undefined as AnimatedNode | undefined,
  });
  const timer = createTimeout(), captureTimer = createTimeout(), mountedRows = new Map<object, string>();
  let naturalHeight = 0, transcript: (ViewRef & Partial<Pick<ListRef, 'scrollToEnd'>>) | null = null, destinationView: ViewRef | null = null;
  let measured: Flight | undefined, revealFrame: number | undefined, frame: number | undefined, animation: CompositeAnimation | undefined;
  let finishCapture: ((size?: { width: number; height: number }) => void) | undefined, unfollow: (() => void) | undefined, finishWait: (() => void) | undefined;

  const stopFrame = (id?: number) => { if (id !== undefined) cancelAnimationFrame(id); return undefined; };
  const is = (id: string) => st.pending()?.id === id;
  function cancel() {
    unfollow?.(); unfollow = undefined; st.pending()?.plan.stop();
    timer.clear(); captureTimer.clear(); finishCapture = undefined;
    frame = stopFrame(frame); revealFrame = stopFrame(revealFrame);
    measured = undefined; destinationView = null; naturalHeight = 0;
    animation?.stop(); animation = undefined; setSt.reset();
    finishWait?.(); finishWait = undefined;
  }
  function revealNaturally(flight: Flight) {
    if (st.pending() !== flight || st.revealed()) return;
    timer.clear(); captureTimer.clear(); finishCapture = undefined; frame = stopFrame(frame); flight.plan.stop();
    timer.schedule(() => { if (st.pending() === flight) cancel(); }, flight.followToEnd ? 240 : 48);
    setSt({ committed: true, rowHeight: 0, capture: null, previousRowOffset: undefined, revealed: true });
    if (flight.followToEnd) frame = requestAnimationFrame(() => { if (st.pending() === flight && revealFrame === undefined) transcript?.scrollToEnd?.({ animated: false }); });
  }
  const runAnim = (progress: ReturnType<typeof createAnimatedValue>, duration: number, deadline: number, onDone: () => void, onErr = onDone) => {
    animation = Animated.timing(progress, { toValue: 1, duration, easing: 'linear' });
    timer.schedule(onDone, deadline); void animation.start().then(onDone, onErr);
  };
  cleanup(cancel);
  effect(() => { const f = st.pending(); if (!f) return; const { width, height } = windowSize(); if (reduceMotion() || width !== f.viewport.width || height !== f.viewport.height) cancel(); });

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
    textTestID: contact ? 'assistant-send-flight' : 'session-send-flight',
    rowOffset: (id: string) => st.pending()?.previousRows.has(id) ? st.previousRowOffset() : undefined,
    trackRow(id: string) { const key = {}; mountedRows.set(key, id); return () => { mountedRows.delete(key); if (is(id) && ![...mountedRows.values()].includes(id)) cancel(); }; },
    measureRow: (id: string, height: number) => { if (reserves(id) && height > initialSendRowHeight) naturalHeight = height; },
    naturalRevealed: (id: string) => is(id) && st.revealed(),
    showingDestination: (id: string) => is(id) && st.retainedDraft() && (st.revealed() || !!st.pose()),
    hidden: is, media: (id: string) => is(id) && st.pending()?.media === true,
    hidesBubble: (id: string) => st.pending()?.media === false && is(id) && !st.pose() && !st.revealed(),
    detach: (view: ViewRef) => { if (destinationView === view) cancel(); },
    confirmReveal(id: string, node: ViewRef | null) {
      const flight = st.pending();
      if (!flight || !node || !owner.showingDestination(id) || revealFrame !== undefined) return;
      const complete = () => { if (st.revealed()) cancel(); else setSt('retainedDraft', false); };
      let anchored = false, visibleFrame = false;
      const confirm = async () => {
        if (st.pending() !== flight) return;
        const list = transcript;
        if (flight.followToEnd && st.revealed() && list) {
          const [row, bounds] = await Promise.all([node.measure(), list.measure()]).catch(() => [null, null]);
          if (st.pending() !== flight) return;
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
    begin(id: string, source: NativeSendFlightSource, options: { sourceInset?: number; reserveRow?: boolean; media?: boolean; requireUpward?: boolean; followToEnd?: boolean; duration?: number } = {}) {
      cancel(); if (reduceMotion()) return;
      const { sourceInset = 0, reserveRow = false, media = false, requireUpward = !media && !reserveRow, followToEnd = false, duration = sendFlightDuration } = options;
      const previousRows = new Set(reserveRow ? mountedRows.values() : []); previousRows.delete(id);
      const initialComposerHeight = composerHeight();
      const desktop = platform?.desktop === true;
      const plan = createSendFlightPlan({ composerHeight: initialComposerHeight, reserveRow, sourceInset, media, capture: media && (platform.os === 'ios' || platform.os === 'android'), requireUpward, alignStartX: desktop, tailOutset: contact ? 8 : undefined, textPadding: media ? { x: 0, y: 0 } : contact ? (desktop ? { x: 12, y: 6 } : { x: 10, y: 5 }) : { x: 12, y: 6 }, lineHeight: media ? undefined : flightLineHeight(contact) });
      const flight: Flight = { id, source, reserveRow, followToEnd, previousRows, media, duration, initialComposerHeight, viewport: windowSize(), plan };
      setSt({ pending: flight, retainedDraft: true });
      timer.schedule(() => revealNaturally(flight), sendFlightLayoutDeadline);
    },
    destination(id: string, view: ViewRef) {
      const flight = st.pending(), list = transcript;
      if (!flight || flight.id !== id || st.revealed()) return;
      destinationView = view;
      if (flight === measured || !list) return;
      measured = flight;
      let snapshotLanding: { viewport?: TranscriptViewport; composerHeight: number } | undefined, snapshotNetDelta = 0;
      const surface = ({ pagePosition, bounds: { size } }: Measurement): SendFlightSurface => {
        const top = Math.max(pagePosition.y, headerBottom()), listBottom = pagePosition.y + size.height, composer = composerHeight(), bottom = listBottom - composer, kbTop = windowSize().height - keyboardFrame().height;
        return { x: pagePosition.x, y: top, width: size.width, height: bottom - top, launchBottom: Math.max(bottom, composer > 0 ? Math.min(listBottom, kbTop) : kbTop) };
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
        runAnim(progress, 70, 300, finish);
      };
      const stillActive = () => st.pending() === flight && !st.revealed();
      const measurePair = () => Promise.all([(destinationView ?? view).measure(), list.measure()]);
      const aim = async () => {
        const source = await flight.source;
        if (!stillActive()) return;
        if (!source) { revealNaturally(flight); return; }
        const viewport = metrics?.();
        if (flight.reserveRow && (!naturalHeight || metrics && !viewport)) { frame = requestAnimationFrame(sample); return; }
        const [target, bounds] = await measurePair();
        if (!stillActive()) return;
        if (!target || !bounds) { frame = requestAnimationFrame(sample); return; }
        const origin = { ...source.pagePosition, ...source.bounds.size };
        const decision = flight.plan.measure(origin, { target: { ...target.pagePosition, ...target.bounds.size }, composerHeight: composerHeight(), rowHeight: naturalHeight, viewport: metrics?.() ?? viewport, surface: surface(bounds) });
        if (decision.kind === 'wait') { frame = requestAnimationFrame(sample); return; }
        if (decision.kind === 'reveal') { revealNaturally(flight); return; }
        if (decision.kind === 'capture') {
          timer.schedule(() => revealNaturally(flight), sendFlightLayoutDeadline);
          finishCapture = size => { if (st.pending() !== flight || !flight.plan.captureFinished(size)) return; captureTimer.clear(); finishCapture = undefined; if (!size) setSt('capture', null); frame = requestAnimationFrame(sample); };
          captureTimer.schedule(() => finishCapture?.(), 90); setSt('capture', flight); return;
        }
        if (decision.kind !== 'animate') return;
        const { displacement, rowHeight: fullHeight, ...landing } = decision.landing, progress = createAnimatedValue(0);
        const move = (from: number) => progress.interpolate({ inputRange: [0, 1], outputRange: [from, 0], easing: sendFlightEase });
        const snapshot = st.capture() === flight, priorOffset = sendFlightPreviousRowOffset(displacement, landing.dy);
        batch(() => {
          if (snapshot) { snapshotLanding = landing; if (flight.reserveRow && follow) unfollow = follow.observe(flight.id, (_, c) => { snapshotNetDelta += c?.netDelta ?? 0; }); }
          if (flight.reserveRow) {
            // Commit the footprint once and visually compensate only rows already on screen.
            if (priorOffset) setSt('previousRowOffset', move(priorOffset));
            if (flight.media) setSt('rowHeight', fullHeight);
          }
          setSt('committed', true);
        });
        // Native List applies its own end anchoring when the reserved height is released.
        // Measure after that commit so take-off never assumes the projected coordinates are already on screen.
        const [pos, committedBounds] = flight.reserveRow || flight.media ? await measurePair() : [target, bounds];
        if (!stillActive()) return;
        if (!pos || !committedBounds || transcript !== list) { revealNaturally(flight); return; }
        const { dx, dy } = flight.plan.flightOffset(origin, { ...pos.pagePosition, ...pos.bounds.size, height: snapshot ? landing.height : pos.bounds.size.height }, surface(committedBounds));
        if (flight.media && dy <= 0) { revealNaturally(flight); return; }
        const nextPrior = sendFlightPreviousRowOffset(priorOffset, dy);
        setSt({ ...(nextPrior !== priorOffset ? { previousRowOffset: nextPrior ? move(nextPrior) : undefined } : {}), pose: { snapshot, translation: flight.media ? [{ translateY: move(dy) }] : dx || dy ? [{ translateX: move(dx) }, { translateY: move(dy) }] : undefined } });
        if (st.pending() !== flight) return;
        timer.clear(); setSt('moving', true); runAnim(progress, flight.duration, flight.duration + 150, land, finish);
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
