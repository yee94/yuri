import { computed, List, mount, safeArea, signal, Text, View, windowSize, type ListRef, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { createNativeHistoryRows } from './history-rows';
import { createNativeHistoryScroll } from './history-scroll';
import { createNativeReadingHold } from './history-reading-hold';
import { NativeHistoryLoading } from './history-loading';
import { language } from './i18n';
import { messageFrom } from './model';

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const page = (start: number) => Array.from({ length: 20 }, (_, offset) => messageFrom({ id: `row-${start + offset}`, type: (start + offset) % 2 ? 'assistant' : 'user', text: `History ${start + offset}` })!);

mount(() => {
  language.set('en');
  const messages = signal(page(200)), loading = signal(false), received = signal(0), adopted = signal(0), worst = signal(0), measured = signal(0);
  const slow = signal(false), indicator = signal(false), broken = signal(false), restored = signal('');
  const short = signal(false);
  const project = createNativeHistoryRows();
  const rows = computed(() => project(messages()));
  let list: ListRef | undefined, historyOlderEdge: ViewRef | undefined, fromLatest = 0, fromOldest = Infinity;
  const cells: { ref: ViewRef; key: () => string }[] = [];
  let first = 200, release: (() => void) | undefined;
  async function loadOlder() {
    if (loading() || first <= 0) return;
    loading.set(true);
    // A slow response stays in flight until the test releases it.
    if (slow()) await new Promise<void>(resolve => { release = resolve; });
    else await wait(150);
    received.set(received() + 1);
    const rest = intent.waitForRest();
    if (rest) await rest;
    const after = await hold.prepare();
    const candidates = await Promise.all(cells.map(async cell => ({ ...cell, identity: cell.key(), frame: await cell.ref.measure() })));
    const anchor = candidates.find(cell => cell.frame && cell.frame.pagePosition.y > 100 && cell.frame.pagePosition.y < windowSize().height - 200);
    if (!anchor?.frame) throw new Error('No visible reading anchor at page adoption');
    const baseline = anchor.frame.pagePosition.y;
    first -= 20;
    messages.set([...page(first), ...messages()]);
    after();
    if (broken()) {
      // Fault injection: the native anchor loses the reader and falls back to the newest rows.
      await wait(16);
      list?.scrollToIndex({ index: keys().length - 1, viewOffset: 0, animated: false });
      await wait(900);
      const cell = cells.find(cell => cell.key() === anchor.identity);
      const final = await cell?.ref.measure();
      restored.set(`restored:${final ? Math.round(Math.abs(final.pagePosition.y - baseline)) : 'lost'}`);
      adopted.set(adopted() + 1); loading.set(false);
      return;
    }
    for (let frame = 0; frame < 30; frame++) {
      await wait(16);
      const cell = cells.find(cell => cell.key() === anchor.identity);
      const after = await cell?.ref.measure();
      if (!after) throw new Error('Reading anchor disappeared during adoption');
      worst.set(Math.max(worst(), Math.abs(after.pagePosition.y - baseline)));
      measured.set(measured() + 1);
    }
    adopted.set(adopted() + 1); loading.set(false);
  }
  const intent = createNativeHistoryScroll({
    current: () => true, loading, more: () => first > 0, error: () => '', loadOlder, loadLatest: async () => {},
    atOlderEdge: async () => {
      if (!list || !historyOlderEdge) return fromOldest <= 24;
      const [viewport, marker] = await Promise.all([list.measure(), historyOlderEdge.measure()]);
      return !!viewport && !!marker && viewport.bounds.size.height > 0
        && marker.pagePosition.y >= viewport.pagePosition.y - 1
        && marker.pagePosition.y < viewport.pagePosition.y + viewport.bounds.size.height;
    },
    onLoadingVisible: value => indicator.set(value),
  });
  const keys = computed(() => rows().map(row => row.key));
  const hold = createNativeReadingHold({
    list: () => list, keys, indexOf: key => { const index = keys().indexOf(key); return index < 0 ? undefined : index; },
    atLatest: () => fromLatest <= 8, pinEdge: intent.atRequestedOlderEdge, interaction: intent.interaction, idle: intent.idle,
  });
  const topInset = () => Math.max(100, safeArea().top + 44);
  return <View class="flex-1 bg-background">
    <View style={{ height: 100 }}><Text>{`received:${received()}`}</Text><Text>{`adoptions:${adopted()}`}</Text><Text>{`drift:${worst()}`}</Text><Text>{`measurements:${measured()}`}</Text><Text>{`requests:${loading() ? 'pending' : 'idle'}`}</Text><Text>{restored()}</Text></View>
    <List testID="history-layout-list" class="flex-1" initialScrollAtEnd maintainVisibleContentPosition={{}} ref={value => { list = value; }} each={rows()} keyExtractor={row => row.key} onScrollDragStart={intent.onScrollDragStart} onScroll={event => { fromOldest = event.offset.y; fromLatest = event.contentSize.height - event.size.height - fromOldest; intent.onScroll(event); }} onScrollEnd={intent.onScrollEnd} onLoadMore={intent.onLoadMore} loadMoreThreshold={.5} onLoadMoreAtStart={intent.onLoadMoreAtStart}
      onTouchStartCapture={intent.onTouchStart} onTouchEndCapture={intent.onTouchEnd} onTouchCancelCapture={intent.onTouchCancel}
      header={() => <View ref={value => { historyOlderEdge = value ?? undefined; }} class="min-h-7" />}>
      {row => <View ref={ref => cells.push({ ref, key: () => row().key })} class="px-3 py-2" style={{ height: short() && row().head.id === 'row-219' ? 300 : 70 + Number(row().head.id.slice(4)) % 4 * 15 }}><Text class="text-foreground">{row().head.text}</Text></View>}
    </List>
    <If when={loading() && indicator()}><NativeHistoryLoading topInset={topInset()} /></If>
    <View style={{ height: 100 }} class="flex-row flex-wrap">
      <Button testID="history-layout-short" onPress={() => { short.set(true); messages.set(page(200).slice(-2)); }}><Text>Short transcript</Text></Button>
      <Button testID="history-layout-slow" onPress={() => slow.set(true)}><Text>Slow history response</Text></Button>
      <Button testID="history-layout-release" onPress={() => { release?.(); release = undefined; }}><Text>Release history response</Text></Button>
      <Button testID="history-layout-broken-anchor" onPress={() => broken.set(true)}><Text>Break native anchor</Text></Button>
      <Button testID="history-layout-manual" disabled={loading()} onPress={() => { void loadOlder(); }}><Text>Load while reading</Text></Button>
    </View>
  </View>;
});
