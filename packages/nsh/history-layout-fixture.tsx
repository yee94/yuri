import { List, mount, safeArea, signal, Text, View, windowSize, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { createNativeHistoryRows } from './history-rows';
import { createNativeHistoryScroll } from './history-scroll';
import { NativeHistoryLoading } from './history-loading';
import { language } from './i18n';
import { messageFrom } from './model';

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const page = (start: number) => Array.from({ length: 20 }, (_, offset) => messageFrom({ id: `row-${start + offset}`, type: (start + offset) % 2 ? 'assistant' : 'user', text: `History ${start + offset}` })!);

mount(() => {
  language.set('en');
  const messages = signal(page(200)), loading = signal(false), received = signal(0), adopted = signal(0), worst = signal(0), measured = signal(0);
  const slow = signal(false);
  const project = createNativeHistoryRows();
  const cells: { ref: ViewRef; key: () => string }[] = [];
  let first = 200;
  async function loadOlder() {
    if (loading() || first <= 0) return;
    loading.set(true);
    await wait(slow() ? 3500 : 150);
    received.set(received() + 1);
    const rest = intent.waitForRest();
    if (rest) await rest;
    const candidates = await Promise.all(cells.map(async cell => ({ ...cell, identity: cell.key(), frame: await cell.ref.measure() })));
    const anchor = candidates.find(cell => cell.frame && cell.frame.pagePosition.y > 100 && cell.frame.pagePosition.y < windowSize().height - 200);
    if (!anchor?.frame) throw new Error('No visible reading anchor at page adoption');
    const baseline = anchor.frame.pagePosition.y;
    first -= 20;
    messages.set([...page(first), ...messages()]);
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
  const intent = createNativeHistoryScroll({ current: () => true, loading, more: () => first > 0, error: () => '', loadOlder, loadLatest: async () => {} });
  const topInset = () => Math.max(100, safeArea().top + 44);
  return <View class="flex-1 bg-background">
    <View style={{ height: 100 }}><Text>{`received:${received()}`}</Text><Text>{`adoptions:${adopted()}`}</Text><Text>{`drift:${worst()}`}</Text><Text>{`measurements:${measured()}`}</Text></View>
    <List testID="history-layout-list" class="flex-1" inverted each={project(messages())} keyExtractor={row => row.key} onScrollDragStart={intent.onScrollDragStart} onScroll={intent.onScroll} onScrollEnd={intent.onScrollEnd} onLoadMore={intent.onLoadMore} loadMoreThreshold={.5} onLoadMoreAtStart={intent.onLoadMoreAtStart}
      onTouchStartCapture={intent.onTouchStart} onTouchEndCapture={intent.onTouchEnd} onTouchCancelCapture={intent.onTouchCancel}
      footer={() => <View class="min-h-7" />}>
      {row => <View ref={ref => cells.push({ ref, key: () => row().key })} class="px-3 py-2" style={{ height: 70 + Number(row().head.id.slice(4)) % 4 * 15 }}><Text class="text-foreground">{row().head.text}</Text></View>}
    </List>
    <If when={loading()}><NativeHistoryLoading topInset={topInset()} /></If>
    <View style={{ height: 100 }}>
      <Button testID="history-layout-slow" onPress={() => slow.set(true)}><Text>Slow history response</Text></Button>
      <Button testID="history-layout-manual" disabled={loading()} onPress={() => { void loadOlder(); }}><Text>Load while reading</Text></Button>
    </View>
  </View>;
});
