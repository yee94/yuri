import { computed, List, type JSX } from 'nsh';

export const nativeVirtualRowsThreshold = 24;

/**
 * Rows inside a transcript List row or any other scrolling ancestor. NSH culls a List by whole rows only, so a long
 * collection in one row would mount every native view. Above the threshold these rows follow the ancestor's viewport.
 * Rows are rebuilt per key and unmounted far from the viewport: keep state that must survive scrolling outside them.
 */
export function NativeVirtualRows<T>(props: {
  each: readonly T[];
  rowKey: (item: T) => string;
  estimatedHeight: number;
  /** Repeats the parent's gap, which only applies between plain rows. */
  gap?: number;
  children: (item: () => T) => JSX.Element;
}) {
  const virtualized = computed(() => props.each.length > nativeVirtualRowsThreshold);
  return <If when={virtualized()} else={<Each of={props.each} key={item => props.rowKey(item)}>{item => props.children(item)}</Each>}>
    <List viewport="parent" each={props.each} keyExtractor={item => props.rowKey(item)} estimatedItemSize={props.estimatedHeight} contentStyle={props.gap ? { gap: props.gap } : undefined}>
      {item => <Each of={[item()]} key={value => props.rowKey(value)}>{value => props.children(value)}</Each>}
    </List>
  </If>;
}
