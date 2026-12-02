import { cleanup, computed, List, mount, signal, Text, View, type ListRef } from 'nsh';
import { Button } from 'nsh/base';
import { createNativeHistoryRows } from './history-rows';
import { createNativeHistoryList } from './history-list';
import { NativeTranscriptBody } from './transcript-body';
import { nativeRowTurnPresentation } from './transcript-tools-turn-model';
import { messageFrom } from './model';

const history = Array.from({ length: 799 }, (_, index) => messageFrom({
  id: `history-${index}`, type: index % 2 ? 'assistant' : 'user', finish: 'stop',
  time: { created: 1_000 * index, streamed: 1_000 * index + 900, completed: 1_000 * index + 950 },
  tokens: { output: 48, reasoning: 8 },
  text: `History ${index} with **bold** text and \`inline code\`.`,
})!);
const tail = (sequence: number) => messageFrom({ id: 'tail', type: 'assistant', text: `Live message ${sequence}` })!;
const target = { kind: 'session' as const, id: 'performance', directory: '/workspace/project', title: 'Performance' };

mount(() => {
  const source = signal([...history, tail(0)]);
  const report = signal('ready');
  const project = createNativeHistoryRows();
  const rows = computed(() => project(source()));
  const historyList = createNativeHistoryList(rows);
  const { keys, observe } = historyList;
  const followBottom = { autoscrollToBottomThreshold: 40 } as const;
  let listUpdates = 0, rowReads = 0, historicalReads = 0, chromeReads = 0, mounts = 0, layouts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let list: ListRef | undefined;
  let sequence = 0;
  const listItems = () => { listUpdates++; return keys(); };
  cleanup(() => clearTimeout(timer));
  function start() {
    report.set('running');
    const before = { listUpdates, rowReads, historicalReads, chromeReads, mounts, layouts };
    const timings: number[] = [];
    function tick() {
      const start = performance.now();
      source.set([...history, tail(++sequence)]);
      rows();
      keys();
      timings.push(performance.now() - start);
      if (timings.length < 40) timer = setTimeout(tick, 32);
      else timer = setTimeout(() => {
        timings.sort((a, b) => a - b);
        report.set(`BENCH ${JSON.stringify({ listUpdates: listUpdates - before.listUpdates, rowReads: rowReads - before.rowReads,
          historicalReads: historicalReads - before.historicalReads, chromeReads: chromeReads - before.chromeReads,
          mounts: mounts - before.mounts, layouts: layouts - before.layouts, medianMs: timings[19], p95Ms: timings[37] })}`);
      }, 150);
    }
    timer = setTimeout(tick, 32);
  }
  return <View class="flex-1" style={{ paddingTop: 64 }}>
    <View class="flex-row">
      <Button testID="stream-bench-start" onPress={start}><Text>Start</Text></Button>
      <Button testID="stream-bench-older" onPress={() => { const index = historyList.indexOf('history-399'); if (index !== undefined) list?.scrollToIndex({ index, animated: false }); }}><Text>Older</Text></Button>
      <Button testID="stream-bench-latest" onPress={() => list?.scrollToEnd({ animated: false })}><Text>Latest</Text></Button>
    </View>
    <Text testID="stream-bench-result" accessibilityLabel={report()} style={{ numberOfLines: 1 }}>{report()}</Text>
    <List testID="stream-bench-list" class="flex-1" initialScrollAtEnd maintainVisibleContentPosition={followBottom} each={listItems()} keyExtractor={key => key} ref={value => { list = value; }}>
      {key => {
        mounts++;
        const observed = observe(key);
        return <If when={(() => {
          rowReads++;
          const row = observed();
          if (row && !row.isLastTurn) historicalReads++;
          return row;
        })()}>{row => {
          const presentation = computed(() => {
            chromeReads++;
            return nativeRowTurnPresentation(row(), row().isLastTurn);
          });
          return <View onLayout={() => { layouts++; }} accessibilityLabel={presentation().tps}>
            <NativeTranscriptBody row={row()} target={target} current={() => true} live streaming={row().key === 'tail'} renderCard={() => <View />} />
          </View>;
        }}</If>;
      }}
    </List>
  </View>;
});
