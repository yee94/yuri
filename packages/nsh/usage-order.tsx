import { cleanup, effect, signal, untracked, View, type JSX, type ScrollRef, type ScrollEvent } from 'nsh';
import { createProjectsOrderGesture, type ProjectsOrderGeometry } from './projects-order-gesture';
import { Icon } from './Icon';
import { t } from './i18n';

export function createUsageOrderScroll(top = () => 0, bottom = () => 0) {
  let node: ScrollRef | undefined, offset = 0, maximum = 0;
  let follow: (() => void) | undefined;
  return {
    dragging: signal(false),
    ref: (ref: ScrollRef) => { node = ref; },
    follow(listener: () => void) {
      follow = listener;
      return () => { if (follow === listener) follow = undefined; };
    },
    onScroll(e: ScrollEvent) {
      const previous = offset;
      offset = Math.max(0, e.offset.y);
      maximum = Math.max(0, e.contentSize.height - e.size.height);
      if (previous !== offset) follow?.();
    },
    async viewport() {
      const frame = await node?.measure();
      if (!frame) return null;
      maximum = 0;
      const inset = top();
      return { top: frame.pagePosition.y + inset, height: frame.bounds.size.height - inset - bottom() };
    },
    offset: () => offset,
    max: () => maximum,
    scrollTo: (y: number) => node?.scrollTo({ y, animated: false }),
  };
}

export function createUsageOrder(
  ids: () => string[],
  enabled: () => boolean,
  save: (from: string, to: string) => void,
  scroll: ReturnType<typeof createUsageOrderScroll>,
  grid = false
) {
  const { dragging } = scroll;
  const geometry: ProjectsOrderGeometry = new Map();
  function Item(props: {
    id: string;
    handleID?: string;
    compactHandle?: boolean;
    label: string;
    width?: number | `${number}%`;
    placement?: { top: number; left: `${number}%` };
    children: (handle: JSX.Element) => JSX.Element;
  }) {
    const id = props.id,
      x = signal(0),
      y = signal(0);
    const gesture = createProjectsOrderGesture({
      id,
      ids,
      geometry,
      grid,
      scroll,
      current: enabled,
      generation: () => 0,
      offset: (value) => y.set(value),
      horizontal: grid ? (value) => x.set(value) : undefined,
      claim() {
        if (dragging()) return null;
        dragging.set(true);
        return () => dragging.set(false);
      },
      commit: (to) => save(id, to),
    });
    effect(() => {
      ids();
      enabled();
      untracked(gesture.reconcile);
    });
    cleanup(() => {
      gesture.dispose();
      geometry.delete(id);
    });
    return (
      <View
        ref={(node) => {
          geometry.set(id, node);
        }}
        style={{
          ...(props.placement ? { position: 'absolute' as const, ...props.placement } : {}),
          width: props.width ?? '100%', zIndex: x() || y() ? 2 : 0, transform: [{ translateX: x() }, { translateY: y() }],
        }}
      >
        {props.children(
          <If when={ids().length > 1}>
            <View
              testID={`usage-drag-${props.handleID ?? id}`}
              {...gesture.handlers}
              class="items-center justify-center"
              style={{ width: props.compactHandle ? 26 : 32, height: props.compactHandle ? 32 : 36, opacity: enabled() ? 0.72 : 0.35 }}
              accessibilityLabel={t('mobile.sessions.dragHandleAria', { label: props.label })}
            >
              <Icon name="drag-move-2" size={props.compactHandle ? 13 : 15} />
            </View>
          </If>
        )}
      </View>
    );
  }
  return { Item, dragging };
}
