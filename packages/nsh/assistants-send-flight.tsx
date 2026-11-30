import { Animated, batch, cleanup, createAnimatedValue, reduceMotion, signal, Text, View, type CompositeAnimation, type ViewRef } from 'nsh';
import { CONTACT_SEND_FLIGHT_DURATION_S, CONTACT_SEND_FLIGHT_VERTICAL_EASE } from '../ui/src/components/assistants/contactSendFlight';
import { assistantAvatarMessageColors } from '../ui/src/lib/assistant-avatar/palette';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { assistantContactTextStyle } from './assistants-bubble';
import { nativeChatSurfaceStyle, nativeChatTextStyle } from './appearance';

type Measurement = NonNullable<Awaited<ReturnType<ViewRef['measure']>>>;
type Flight = { id: string; text: string; source: Promise<Measurement | null>; sourceInset: number };
type Landing = { x: number; y: number; width: number; height: number };
const duration = CONTACT_SEND_FLIGHT_DURATION_S * 1000;

export function createNativeSendFlight(contact: boolean) {
  const pending = signal<Flight | null>(null);
  const pose = signal<(Landing & { dx: ReturnType<typeof createAnimatedValue>; dy: ReturnType<typeof createAnimatedValue> }) | null>(null);
  const moving = signal(false);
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
    animation?.stop();
    animation = undefined;
    batch(() => { pending.set(null); pose.set(null); moving.set(false); });
  }
  cleanup(cancel);
  const owner = { pending, pose, moving, cancel,
    ref(value: ViewRef | null) {
      surface = value;
      const flight = pending();
      if (value && flight && destinationView) owner.destination(flight.id, destinationView);
    },
    begin(id: string, text: string, source: Flight['source'], sourceInset = 0) {
      cancel();
      if (reduceMotion()) return;
      pending.set({ id, text, source, sourceInset });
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
        if (!origin || !target) { frame = requestAnimationFrame(sample); return; }
        const { width, height } = target.bounds.size;
        const { x, y } = target.pagePosition;
        const landing = { x: x - origin.pagePosition.x, y: y - origin.pagePosition.y, width, height };
        const dy = source.pagePosition.y + flight.sourceInset - y - (contact ? 5 : 6);
        if (width <= 0 || height <= 0 || dy < 0 || !previous ||
          Math.abs(previous.x - landing.x) > .5 || Math.abs(previous.y - landing.y) > .5 ||
          previous.width !== width || previous.height !== height) {
          previous = landing;
          frame = requestAnimationFrame(sample);
          return;
        }
        const dx = createAnimatedValue(source.pagePosition.x - x - (contact ? 10 : 12));
        const vertical = createAnimatedValue(dy);
        pose.set({ ...landing, dx, dy: vertical });
        frame = requestAnimationFrame(() => {
          if (pending() !== flight) return;
          clearTimeout(timer);
          moving.set(true);
          animation = Animated.parallel([
            Animated.timing(dx, { toValue: 0, duration, easing: [0.23, 1, 0.32, 1] }),
            Animated.timing(vertical, { toValue: 0, duration, easing: [...CONTACT_SEND_FLIGHT_VERTICAL_EASE] }),
          ]);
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
    <If when={flight.pose()}>{pose => <View testID={seed === undefined ? 'session-send-flight' : 'assistant-send-flight'} style={{ position: 'absolute', left: pose().x, top: pose().y,
      width: pose().width, height: pose().height, transform: [{ translateX: pose().dx }, { translateY: pose().dy }] }}>
      <View class={seed === undefined ? nativeSessionUserBubbleClass : undefined} style={{ width: '100%', height: '100%', overflow: 'hidden', ...(seed === undefined
        ? nativeSessionUserBubbleStyle()
        : { paddingHorizontal: 10, paddingTop: 5, borderRadius: 18, backgroundColor: assistantAvatarMessageColors(resolveAssistantAvatar(seed).color).background }) }}>
        <Text class="text-foreground" style={seed === undefined ? nativeChatTextStyle('user') : assistantContactTextStyle(true, seed)}>{flight.pending()?.text}</Text>
      </View>
    </View>}</If>
  </View>;
}

export const nativeSessionUserBubbleClass = 'bg-chat-user rounded-xl px-3 py-1.5';
export const nativeSessionUserBubbleStyle = () => ({ ...nativeChatSurfaceStyle('user'), borderBottomRightRadius: 4 });
