import { computed, signal, Text, View, type JSX } from 'nsh';
import { Button, TextView, type TextViewStyles } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { colorScheme, token } from './appearance-colors';
import { parseOpenUI, type Tone, type Widget } from './openui';
import { LinePlot } from './openui-line';

type Item = { label: string; value: string; percent: number; tone?: Tone };
type Section = { kind: Widget['kind']; items: Item[]; widget: Widget };

function sections(rows: Widget[]) {
  const result: Section[] = [];
  for (const row of rows) {
    const last = result.at(-1);
    if (!('label' in row)) {
      result.push({ kind: row.kind, widget: row, items: [] });
      continue;
    }
    const item = { label: row.label, value: row.value, percent: 'percent' in row ? row.percent : 0, tone: 'tone' in row ? row.tone : undefined };
    if (last?.kind === row.kind && row.kind !== 'progress') {
      last.items.push(item);
    } else {
      // Some models put the caption in TextContent immediately before Progress(75).
      if (row.kind === 'progress' && !item.label && last?.widget.kind === 'text') {
        item.label = last.widget.text;
        result.pop();
      }
      result.push({ kind: row.kind, widget: row, items: [item] });
    }
  }
  return result;
}

const tint = (amount: number) => `color-mix(in srgb, ${token('foreground')} ${amount}%, transparent)`;
const caption = () => ({ ...nativeChatTextStyle('meta'), color: token('muted-foreground') });
const body = () => ({ ...nativeChatTextStyle('assistant'), color: token('foreground') });

function toneColor(tone?: Tone) {
  if (tone === 'warning') return colorScheme() === 'dark' ? '#ffbf63' : '#975600';
  return token(tone === 'success' ? 'success' : tone === 'error' ? 'destructive' : tone === 'info' ? 'primary' : 'foreground');
}

function Group(props: { node: Extract<Widget, { groups: unknown }> }): JSX.Element {
  const chosen = signal(0), expanded = signal(false);
  const tabs = () => props.node.kind === 'tabs', details = () => props.node.kind === 'details';
  const index = () => Math.min(chosen(), props.node.groups.length - 1);
  const selected = computed(() => props.node.groups[index()]);
  const content = computed(() => sections(selected().children));
  return <If when={props.node.kind === 'row'} else={<View class="gap-2">
    <If when={tabs()}>
      <View class="flex-row flex-wrap gap-1">
        <Each of={props.node.groups}>{(group, i) =>
          <Button class="rounded-lg px-3 py-2" style={{ backgroundColor: i() === index() ? tint(10) : 'transparent' }} onPress={() => chosen.set(i())}>
            <Text style={{ ...caption(), color: i() === index() ? token('primary') : token('muted-foreground') }}>{group().title}</Text>
          </Button>}
        </Each>
      </View>
    </If>
    <If when={details()}>
      <Button class="py-1" style={{ alignSelf: 'flex-start' }} onPress={() => expanded.set(!expanded())}>
        <Text style={body()}>{`${expanded() ? '▾' : '▸'} ${selected().title}`}</Text>
      </Button>
    </If>
    <If when={props.node.kind === 'card' && !!selected().title}>
      <Text style={{ ...body(), fontWeight: '600' }}>{selected().title}</Text>
    </If>
    <If when={!details() || expanded()}><Report sections={content()} nested /></If>
  </View>}>
    <View class="flex-row flex-wrap gap-3">
      <Each of={props.node.groups}>{group => <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 132 }}>
        <Report sections={sections(group().children)} nested />
      </View>}</Each>
    </View>
  </If>;
}

function Block(props: { node: Widget; first: boolean }): JSX.Element {
  const group = computed(() => { const n = props.node; return 'groups' in n ? n : null; });
  const notice = computed(() => { const n = props.node; return 'title' in n ? n : null; });
  const steps = computed(() => { const n = props.node; return n.kind === 'steps' ? n : null; });
  const text = computed(() => { const n = props.node; return n.kind === 'text' || n.kind === 'fallback' ? n.text : ''; });
  const line = computed(() => { const n = props.node; return n.kind === 'line' ? n.data : null; });
  const table = computed(() => { const n = props.node; return n.kind === 'table' ? n.cells : null; });
  return <View>
    <If when={text()}><Text style={{ ...body(), fontWeight: props.first ? '600' : '400' }}>{text()}</Text></If>
    <If when={group()}>{g => <Group node={g()} />}</If>
    <If when={line()}>{data => <LinePlot data={data()} />}</If>
    <If when={notice()}>{n => <View class="gap-1" style={{
      alignSelf: n().kind === 'badge' ? 'flex-start' : 'stretch', borderRadius: 8, padding: n().kind === 'badge' ? 6 : 12,
      backgroundColor: `color-mix(in srgb, ${toneColor(n().tone)} 9%, transparent)`,
    }}>
      <If when={!!n().title}><Text style={{ ...body(), fontWeight: '600' }}>{n().title}</Text></If>
      <Text style={{ ...(n().kind === 'badge' ? caption() : body()), color: toneColor(n().tone) }}>{n().text}</Text>
    </View>}</If>
    <If when={table()}>{cells => <View class="overflow-hidden rounded-lg">
      <Each of={cells()}>{(row, i) => <View class="flex-row" style={{ backgroundColor: i() === 0 ? tint(8) : i() % 2 ? tint(3) : 'transparent' }}>
        <Each of={row()}>{cell => <Text class="flex-1" style={{ ...caption(), padding: 6, fontWeight: i() ? '400' : '600', color: token('foreground') }}>{cell()}</Text>}</Each>
      </View>}</Each>
    </View>}</If>
    <If when={steps()}>{list => <View class={list().horizontal ? 'flex-row flex-wrap gap-2' : 'gap-2'}>
      <Each of={list().steps}>{(step, i) => <View class="flex-row gap-2" style={list().horizontal ? { flexBasis: 120, flexGrow: 1, flexShrink: 1 } : {}}>
        <Text style={{ ...body(), color: toneColor(step().status === 'done' ? 'success' : step().status === 'blocked' ? 'error' : 'info') }}>
          {step().status === 'done' ? '✓' : step().status === 'blocked' ? '!' : step().status === 'current' ? '●' : `${i() + 1}.`}
        </Text>
        <View class="flex-1">
          <Text style={step().status === 'todo' ? caption() : body()}>{step().title}</Text>
          <If when={!!step().body}><Text style={caption()}>{step().body}</Text></If>
        </View>
      </View>}</Each>
    </View>}</If>
  </View>;
}

function Report(props: { sections: Section[]; nested?: boolean }): JSX.Element {
  return <View class="rounded-xl" style={props.nested ? { gap: 10 } : { padding: 16, gap: 12, backgroundColor: token('card'), borderWidth: 1, borderColor: token('border') }}>
    <Each of={props.sections}>{(section, index) => <View>
      <If when={!section().items.length}>
        <Block node={section().widget} first={index() === 0} />
      </If>
      <If when={section().kind === 'metric'}>
        <View class="flex-row flex-wrap gap-2">
          <Each of={section().items}>{item => <View class="rounded-lg" style={{ flexBasis: 124, flexGrow: 1, flexShrink: 1, padding: 12, gap: 4, backgroundColor: tint(5) }}>
            <Text style={caption()}>{item().label}</Text>
            <Text style={{ ...body(), color: toneColor(item().tone), fontSize: body().fontSize * 1.18, fontWeight: '600' }}>{item().value}</Text>
          </View>}</Each>
        </View>
      </If>
      <If when={section().kind === 'progress'}>
        <View class="gap-2">
          <View class="flex-row items-center gap-2">
            <Text class="flex-1" style={body()}>{section().items[0].label}</Text>
            <Text style={{ ...body(), fontWeight: '600', color: token('primary') }}>{section().items[0].value}</Text>
          </View>
          <View class="overflow-hidden rounded-full" style={{ height: 8, backgroundColor: tint(10) }}>
            <View class="rounded-full" style={{ height: 8, width: `${section().items[0].percent}%`, backgroundColor: token('primary') }} />
          </View>
        </View>
      </If>
      <If when={section().kind === 'bar'}>
        <View class="gap-2">
          <Each of={section().items}>{item => <View class="flex-row items-center gap-3">
            <Text style={{ ...caption(), width: '26%' }}>{item().label}</Text>
            <View class="flex-1 overflow-hidden rounded-sm" style={{ height: 12, backgroundColor: tint(5) }}>
              <View class="rounded-sm" style={{ height: 12, width: `${item().percent}%`, backgroundColor: token('primary'), opacity: 0.8 }} />
            </View>
            <Text style={{ ...caption(), color: token('foreground'), minWidth: '16%', maxWidth: '32%', textAlign: 'right' }}>{item().value}</Text>
          </View>}</Each>
        </View>
      </If>
    </View>}</Each>
  </View>;
}

export function MessageUI(props: { source: string; language: string; meta?: string; styles?: TextViewStyles }) {
  const report = computed(() => {
    const rows = parseOpenUI(props.source);
    return rows ? sections(rows) : null;
  });
  return <If when={report()} else={<TextView document={{ blocks: [{ type: 'codeBlock', code: props.source, language: props.language, meta: props.meta }] }}
    selectable styles={props.styles} codeBlockActions={[{ id: 'copy' }]} />}>
    {value => <Report sections={value()} />}
  </If>;
}
