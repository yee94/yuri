import { Animated, batch, cleanup, createAnimatedValue, Image, reduceMotion, signal, Text, token, View, type CompositeAnimation, type JSX, type ViewRef } from 'nsh';
import { assistantAvatarMessageColors } from '../ui/src/lib/assistant-avatar/palette';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { assistantContactTextStyle } from './assistants-bubble';
import { assistantBubblePath } from './assistants-presentation';
import { nativeChatSurfaceStyle, nativeChatTextStyle } from './appearance';

type Measurement = NonNullable<Awaited<ReturnType<ViewRef['measure']>>>;
type Flight = { id: string; text: string; source: Promise<Measurement | null>; sourceInset: number; reserveRow: boolean };
type Landing = { x: number; y: number; width: number; height: number };
type FlightPose = Landing & { dx: number; dy: number; progress: ReturnType<typeof createAnimatedValue> };
const duration = 250;
const initialRowHeight = 1;

export function createNativeSendFlight(contact: boolean) {
  const pending = signal<Flight | null>(null);
  const pose = signal<FlightPose | null>(null);
  const moving = signal(false);
  const rowHeight = signal(initialRowHeight);
  let naturalHeight = 0;
  let surface: ViewRef | null = null;
  let destinationView: ViewRef | null = null;
  let measured: Flight | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;
  let animation: CompositeAnimation | undefined;
  function cancel() {
    clearTimeout(timer);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    measured = undefined;
    destinationView = null;
    naturalHeight = 0;
    animation?.stop();
    animation = undefined;
    batch(() => { pending.set(null); pose.set(null); moving.set(false); rowHeight.set(initialRowHeight); });
  }
  cleanup(cancel);
  const reserves = (id: string) => pending()?.id === id && pending()?.reserveRow === true;
  const owner = { pending, pose, moving, cancel, reserves,
    rowHeight: (id: string) => reserves(id) ? rowHeight() : undefined,
    measureRow(id: string, height: number) {
      if (reserves(id) && height > initialRowHeight) naturalHeight = height;
    },
    ref(value: ViewRef | null) {
      surface = value;
      const flight = pending();
      if (value && flight && destinationView) owner.destination(flight.id, destinationView);
    },
    begin(id: string, text: string, source: Flight['source'], sourceInset = 0, reserveRow = false) {
      cancel();
      if (reduceMotion()) return;
      pending.set({ id, text, source, sourceInset, reserveRow });
      timer = setTimeout(cancel, contact ? 600 : 1500);
    },
    hidden: (id: string) => pending()?.id === id,
    destination(id: string, view: ViewRef) {
      const flight = pending();
      const root = surface;
      if (!flight || flight.id !== id || flight === measured) return;
      destinationView = view;
      if (!root) return;
      measured = flight;
      let previous: Landing | undefined;
      const aim = async () => {
        const [source, target, origin] = await Promise.all([flight.source, view.measure(), root.measure()]);
        if (pending() !== flight) return;
        if (!source) { cancel(); return; }
        if (!origin || !target || flight.reserveRow && !naturalHeight) { frame = requestAnimationFrame(sample); return; }
        const { width, height } = target.bounds.size;
        const { x } = target.pagePosition;
        // The inverted List keeps the row's bottom edge pinned as its footprint grows.
        const y = target.pagePosition.y - (flight.reserveRow ? naturalHeight - initialRowHeight : 0);
        const landing = { x: x - origin.pagePosition.x, y: y - origin.pagePosition.y, width, height };
        const dy = source.pagePosition.y + flight.sourceInset - y - (contact ? 5 : 6);
        if (width <= 0 || height <= 0 || dy < 0 || !flight.reserveRow && (!previous ||
          Math.abs(previous.x - landing.x) > .5 || Math.abs(previous.y - landing.y) > .5 ||
          previous.width !== width || previous.height !== height)) {
          previous = landing;
          frame = requestAnimationFrame(sample);
          return;
        }
        const progress = createAnimatedValue(0);
        const dx = source.pagePosition.x - x - (contact ? 10 : 12);
        pose.set({ ...landing, dx, dy, progress });
        frame = requestAnimationFrame(() => {
          if (pending() !== flight) return;
          clearTimeout(timer);
          moving.set(true);
          animation = Animated.timing(progress, { toValue: 1, duration, easing: 'linear' });
          if (flight.reserveRow) {
            const started = performance.now();
            const grow = (now: number) => {
              if (pending() !== flight) return;
              const elapsed = Math.max(0, Math.min(1, (now - started) / duration));
              rowHeight.set(initialRowHeight + (naturalHeight - initialRowHeight) * (1 - (1 - elapsed) ** 3));
              if (elapsed < 1) frame = requestAnimationFrame(grow);
            };
            frame = requestAnimationFrame(grow);
          }
          timer = setTimeout(finish, duration + 150);
          void animation.start().then(finish, finish);
        });
      };
      function finish() { if (pending() === flight) cancel(); }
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
    <If when={flight.pose()}>{value => {
      const { x, y, width, height, dx, dy, progress } = value();
      const contact = seed !== undefined;
      const move = (from: number, easing: [number, number, number, number]) => progress.interpolate({ inputRange: [0, 1], outputRange: [from, 0], easing });
      const textX = move(dx, [.22, .7, .36, 1]);
      const textStyle = contact ? assistantContactTextStyle(true, seed) : nativeChatTextStyle('user');
      const foreground = String(token('foreground'));
      const outline = contact ? 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width + 16}" height="${height}" viewBox="0 0 ${width + 16} ${height}"><path fill="${assistantAvatarMessageColors(resolveAssistantAvatar(seed).color).background}" d="${assistantBubblePath(width, height, true)}"/></svg>`) : undefined;
      return <View testID={seed === undefined ? 'session-send-flight' : 'assistant-send-flight'} style={{ position: 'absolute', left: x, top: y, width, height,
        transform: [{ translateY: move(dy, [.22, .3, .34, 1]) }] }}>
        <View class={contact ? undefined : 'bg-chat-user rounded-xl'} style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0,
          ...(contact ? {} : nativeSessionUserBubbleStyle()),
          opacity: progress.interpolate({ inputRange: [0, .1, .85, 1], outputRange: [0, .04, 1, 1] }),
          transformOrigin: 'top right', transform: [{ scaleX: textX.mul(-1 / width).add(1) }],
        }}><If when={outline}>{src => <Image src={src()} style={{ position: 'absolute', left: -8, top: 0, width: width + 16, height, objectFit: 'fill' }} />}</If></View>
        <View style={{ height, overflow: 'hidden', paddingHorizontal: contact ? 10 : 12, paddingTop: contact ? 5 : 6, transform: [{ translateX: textX }] }}>
          <Text style={{ ...textStyle, color: progress.interpolate({ inputRange: [0, .45, 1], outputRange: [foreground, foreground, String(textStyle.color ?? foreground)] }) }}>{flight.pending()?.text}</Text>
        </View>
      </View>;
    }}</If>
  </View>;
}

export function NativeSendFlightRow(props: { flight: ReturnType<typeof createNativeSendFlight>; id: string; render: (measure: (height: number) => void) => JSX.Element }) {
  return <View style={props.flight.reserves(props.id) ? { height: props.flight.rowHeight(props.id), overflow: 'hidden' } : undefined}>
    {props.render(height => props.flight.measureRow(props.id, height))}
  </View>;
}

export const nativeSessionUserBubbleClass = 'bg-chat-user rounded-xl px-3 py-1.5';
export const nativeSessionUserBubbleStyle = () => ({ ...nativeChatSurfaceStyle('user'), borderBottomRightRadius: 4 });
