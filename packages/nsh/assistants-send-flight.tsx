import { cleanup, reduceMotion, signal, Text, View, type ViewRef } from 'nsh';
import { CONTACT_SEND_FLIGHT_DURATION_S, CONTACT_SEND_FLIGHT_VERTICAL_EASE } from '../ui/src/components/assistants/contactSendFlight';
import { assistantAvatarMessageColors } from '../ui/src/lib/assistant-avatar/palette';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { assistantContactTextStyle } from './assistants-bubble';

type Measurement = NonNullable<Awaited<ReturnType<ViewRef['measure']>>>;
type Flight = { id: string; text: string; source: Promise<Measurement | null> };
const duration = CONTACT_SEND_FLIGHT_DURATION_S * 1000;

export function createAssistantSendFlight() {
  const pending = signal<Flight | null>(null);
  const pose = signal<{ x: number; y: number; width: number; height: number; dx: number; dy: number } | null>(null);
  const moving = signal(false);
  let surface: ViewRef | null = null;
  let measured: Flight | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;
  function cancel() {
    clearTimeout(timer);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    measured = undefined;
    pending.set(null); pose.set(null); moving.set(false);
  }
  cleanup(cancel);
  return { pending, pose, moving, cancel,
    ref(value: ViewRef | null) { surface = value; },
    begin(id: string, text: string, source: Flight['source']) {
      cancel();
      if (reduceMotion()) return;
      pending.set({ id, text, source });
      timer = setTimeout(cancel, 600);
    },
    hidden: (id: string) => pending()?.id === id,
    destination(id: string, view: ViewRef) {
      const flight = pending();
      if (!flight || flight.id !== id || flight === measured || !surface) return;
      measured = flight;
      void Promise.all([flight.source, view.measure(), surface.measure()]).then(([source, target, root]) => {
        if (pending() !== flight) return;
        if (!source || !target || !root || target.bounds.size.width <= 0 || target.bounds.size.height <= 0) { cancel(); return; }
        const { x, y } = target.pagePosition;
        const { width, height } = target.bounds.size;
        pose.set({ x: x - root.pagePosition.x, y: y - root.pagePosition.y, width, height,
          dx: source.pagePosition.x - x - 4, dy: source.pagePosition.y - y });
        clearTimeout(timer);
        frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => {
          moving.set(true); timer = setTimeout(cancel, duration);
        }); });
      }).catch(() => { if (pending() === flight) cancel(); });
    },
  };
}

export function AssistantSendFlight(props: { flight: ReturnType<typeof createAssistantSendFlight>; seed: string }) {
  const flight = props.flight;
  return <View ref={flight.ref} class="absolute inset-0" accessible={false} accessibilityElementsHidden style={{ zIndex: 8, pointerEvents: 'none' }}>
    <If when={flight.pose()}>{pose => <View testID="assistant-send-flight" style={{ position: 'absolute', left: pose().x, top: pose().y,
      width: pose().width, height: pose().height, transform: [{ translateX: flight.moving() ? 0 : pose().dx }],
      transitionProperty: 'transform', transitionDuration: duration, transitionTimingFunction: 'cubic-bezier(0.23, 1, 0.32, 1)' }}>
      <View style={{ width: '100%', height: '100%', paddingHorizontal: 10, paddingTop: 5, borderRadius: 18, overflow: 'hidden',
        backgroundColor: assistantAvatarMessageColors(resolveAssistantAvatar(props.seed).color).background,
        transform: [{ translateY: flight.moving() ? 0 : pose().dy }], transitionProperty: 'transform', transitionDuration: duration,
        transitionTimingFunction: `cubic-bezier(${CONTACT_SEND_FLIGHT_VERTICAL_EASE.join(', ')})` }}>
        <Text style={assistantContactTextStyle(true, props.seed)}>{flight.pending()?.text}</Text>
      </View>
    </View>}</If>
  </View>;
}
