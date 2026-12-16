import { expect, it } from 'vitest';
import { parse } from '@openuidev/lang-core';
import { displayParams } from './openui-catalog';
import { parseOpenUI } from './openui';
import { sandboxDocument } from './message-html-sandbox';

it('agrees with the official OpenUI parser on named data, forward references and numeric literals', () => {
  const source = `root = Stack([plot])
plot = LineChart(labels, [train], "ms")
// Samples need not be defined before the chart.
train = Series('Train', values)
labels = ["A", "B", "C"]
values = [-1, 1.25e-3, 0]`;
  const official = parse(source, displayParams);
  expect(official.meta.errors).toEqual([]);
  expect(official.root).toMatchObject({ typeName: 'Stack', props: { children: [
    { typeName: 'LineChart', props: { labels: ['A', 'B', 'C'], series: [
      { typeName: 'Series', props: { name: 'Train', values: [-1, 0.00125, 0] } },
    ], unit: 'ms' } },
  ] } });
  expect(parseOpenUI(source)).toEqual([{ kind: 'line', data: {
    labels: ['A', 'B', 'C'], series: [{ name: 'Train', values: [-1, 0.00125, 0] }], unit: 'ms',
  } }]);
});

it('accepts the complete display catalog in both parsers', () => {
  const source = `root = Stack([summary, views, details])
summary = Card("Run", [Row([Stat("Speed", 12), Badge("OK", "success")]), Progress("Done", 5, 10)])
views = Tabs([Tab("Charts", [BarChart(["x"], [s]), LineChart(["x"], [s])]), Tab("Data", [Table(["x"], [[12]])])])
s = Series("Samples", [12])
details = Details("More", [Text("Test"), Callout("Ready"), KeyValue([{label:"A",value:1}]), Steps([{title:"End"}])])`;
  expect(parse(source, displayParams).meta.errors).toEqual([]);
  const result = parseOpenUI(source);
  expect(result?.map(row => row.kind)).toEqual(['card', 'tabs', 'details']);
  expect(JSON.stringify(result)).not.toContain('"fallback"');
  for (const name of displayParams.keys()) expect(source).toContain(`${name}(`);
});

it.each(['root=Text($user)', 'root=Text(@Sum([1,2]))', 'root=Text(1+2)',
  'root=Text("x", "extra")', 'root=Text("x") Text("ignored")',
  'root=Text("x")\n$state = 1', 'root=Text(1e999)', 'root=Progress(50)\nignored',
  'root=Stack([a])\na=b\nb=a', 'root=Stack([missing])',
  `root=Text(${'['.repeat(500)}1${']'.repeat(500)})`,
  `root=Stack([${'group,'.repeat(64)}])\ngroup=Stack([${'Text("x"),'.repeat(64)}])`,
])('rejects non-display or excessive programs without invoking the runtime %#', source => {
  expect(parseOpenUI(source)).toBeNull();
});

it('renders the forward references from #250 in display order', () => {
  expect(parseOpenUI(`root = Stack([p,k])
p = Progress("任务进度",75,100)
k = KeyValue([{label:"已完成",value:"75 项"},{label:"剩余",value:"25 项"}])`)).toEqual([
    { kind: 'progress', label: '任务进度', percent: 75, value: '75%' },
    { kind: 'metric', label: '已完成', value: '75 项' },
    { kind: 'metric', label: '剩余', value: '25 项' },
  ]);
});

it('scales series together and retains unsupported labels next to valid items', () => {
  expect(parseOpenUI(`root=Stack([Unknown("idle"), BarChart(["A"],[s,Series("peak",[8])],"GB")])
s=Series("now",[4])`)).toMatchObject([
    { kind: 'fallback', text: 'Unknown · idle' },
    { label: 'A · now', percent: 50, value: '4GB' }, { label: 'A · peak', percent: 100 },
  ]);
  expect(parseOpenUI('root=Chart(["a","b"],[0,0])')?.[1]).toMatchObject({ percent: 0 });
});

it('keeps series, missing samples, signs, units and time labels for the native plot', () => {
  expect(parseOpenUI(`root=LineChart(["A","B","C"],[s,Series("flat",[1,1,1])],"°C")
s=Series("sensor",[-2,null,4])`)).toEqual([{ kind: 'line', data: {
    labels: ['A', 'B', 'C'], unit: '°C',
    series: [{ name: 'sensor', values: [-2, null, 4] }, { name: 'flat', values: [1, 1, 1] }],
  } }]);
  expect(parseOpenUI('root=LineChart(["A"],[0])')).toMatchObject([{ kind: 'line' }]);
  expect(parseOpenUI('root=BarChart(["A","B"],[3,1],"GB",true)')).toMatchObject([
    { text: 'Σ 4GB' }, { percent: 75 }, { percent: 25 },
  ]);
});

it('retains nesting and resolves referenced tabs without flattening their content', () => {
  expect(parseOpenUI(`root=Tabs([overview, Tab("Data",[Table(["x"],[[1]])])])
overview=Tab("Overview",[Card("Run",[Details("Log",[Badge("OK","success")])])])`)).toMatchObject([
    { kind: 'tabs', groups: [
      { title: 'Overview', children: [{ kind: 'card', groups: [{ title: 'Run', children: [{ kind: 'details' }] }] }] },
      { title: 'Data', children: [{ kind: 'table', cells: [['x'], ['1']] }] },
    ] },
  ]);
});

it.each(['root=LineChart(["a"],[null])', 'root=LineChart(["a"],[1,2])',
  'root=LineChart(["a"],[Series("a",[true])])', 'root=Details("x",[root])',
  'root=Table(["a","b"],[[1]])', 'root=Steps([{title:"x",status:"wrong"}])',
  'root=Tabs([Tab("a",[root])])', 'root=Row([x,x,x,x,x,x])\nx=Row([root])',
])('rejects invalid chart data and recursive layouts %#', source => expect(parseOpenUI(source)).toBeNull());

it.each(['root=Stack([root])', 'root=Stack([missing])', 'root=Progress("x",1,0)',
  'root=Text("partial"', 'root=Text("ok"); globalThis.bad=true', 'root=Chart(["a"],[1,2])',
  'root=Text("a")\nroot=Text("b")', `root=Stack([${'Text("x"),'.repeat(100)}])`,
  `root=Text("${'x'.repeat(16384)}")`])('falls back to source for invalid or excessive input %#', source => {
  expect(parseOpenUI(source)).toBeNull();
});

it('keeps user markup inside a script-only sandbox even with quotes and closing tags', () => {
  const html = sandboxDocument('"></iframe><script>hello()</script>&quot;');
  expect(html).toContain('sandbox="allow-scripts"');
  expect(html).toContain("default-src 'none'");
  expect(html).not.toContain('<script>');
  expect(html).toContain('&quot;&gt;&lt;/iframe&gt;');
  expect(html).toContain('&amp;quot;');
});
it('renders a DeepSeek training report with standalone progress and keyed metrics', () => {
  const report = `root = Stack([header, progressSection, metricsSection, chartSection])

header = TextContent("Training Task · llama-3-8b-finetune")

progressSection = Stack([
  TextContent("Progress — Step 750 / 1000 (Epoch 2 of 3)"),
  Progress(75)
])

metricsSection = Stack([
  TextContent("Latest Metrics"),
  KeyValue([
    {"key": "Train Loss", "value": 1.24},
    {"key": "Val Loss", "value": 1.41},
    {"key": "Learning Rate", "value": "2.0e-5"},
    {"key": "Throughput", "value": "1.8k tok/s"}
  ])
])

chartSection = Stack([
  TextContent("Train Loss by Epoch"),
  BarChart(["Epoch 1", "Epoch 2", "Epoch 3"], [1.92, 1.51, 1.24])
])`;
  const rows = parseOpenUI(report);
  expect(rows).toHaveLength(12);
  expect(rows?.[1]).toMatchObject({ kind: 'text', text: 'Progress — Step 750 / 1000 (Epoch 2 of 3)' });
  expect(rows?.[2]).toMatchObject({ kind: 'progress', percent: 75, value: '75%' });
  expect(rows?.[4]).toEqual({ kind: 'metric', label: 'Train Loss', value: '1.24' });
  expect(rows?.[11]).toMatchObject({ kind: 'bar', label: 'Epoch 3', value: '1.24' });
});
