import { cleanup, Clipboard, computed, effect, platform, Text, untracked, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { token } from './appearance-colors';
import { Icon } from './Icon';
import { t } from './i18n';
import { createStore, createTimeout } from './kit';
import { SettingsSwitch } from './settings-controls';
import type { SettingsRequest } from './settings-protocol';
import {
  detailPath, memoryPath, operationId, period, policyPath, ranges, reportText, sourceLinks, statuses, updateEntry,
  type Entry, type MemoryKind, type MemoryPage, type Period, type Source,
} from './usage-memory-core';

const kinds = ['all', 'matter', 'memory', 'summary'] as const;
const kindLabel = (kind: MemoryKind) => t(kind === 'memory' ? 'insights.memory.fact' : `insights.memory.${kind}`);
const statusLabel = (status?: string) => {
  const key = statuses.find(v => v === status);
  return key ? t(`insights.memory.${key}`) : status === 'forgotten' ? t('insights.memory.forgotten') : '';
};
const day = (time: number) => {
  const d = new Date(time);
  return `${d.getFullYear()}.${String(d.getMonth()+1).padStart(2,'0')}.${String(d.getDate()).padStart(2,'0')}`;
};
const row = 'flex-row items-center gap-2';
const quiet = 'rounded-lg px-2 items-center justify-center hover:bg-accent active:bg-accent';
const small = 'text-xs text-muted-foreground';
const field = 'rounded-lg bg-secondary text-foreground px-3 py-2';
const height = platform.desktop ? 29 : 38;
const chip = (selected: boolean) => ({ minHeight: height, ...(selected ? { backgroundColor: token('secondary') } : {}) });

export function UsageMemory(props: {
  active: boolean; send: SettingsRequest; projectName: (id: string) => string;
  sourceTitle: (ref: Source) => string; openSource: (ref: Source) => Promise<boolean>;
}) {
  const [ui, set] = createStore({
    enabled: null as boolean | null, busy: false, error: '', page: null as MemoryPage | null,
    kind: 'all' as MemoryKind, project: '', agent: '', status: '', search: false, q: '', menu: '',
    unit: 'week' as Period, shift: 0, entry: null as Entry | null, body: '', title: '', state: '',
    locked: [] as string[], confirming: false, report: '', copied: false,
  });
  const timer = createTimeout();
  let epoch = 0;
  const dateRange = computed(() => period(ui.unit(), new Date(), ui.shift()));
  const filter = () => ({ projectId: ui.project(), agentKey: ui.agent(), status: ui.status(), q: ui.q().trim(),
    ...(ui.kind() === 'summary' ? dateRange() : {}) });
  const project = (id?: string) => !id ? t('insights.memory.projects') : id === 'account' ? t('insights.memory.global') : props.projectName(id);
  const rangeTitle = () => day(dateRange().start) + (ui.unit() === 'day' ? '' : ` – ${day(dateRange().end - 1)}`);
  const headline = (entry: Entry) => entry.status === 'forgotten' ? t('insights.memory.forgotten') : entry.title || entry.preview || entry.remaining?.[0] || kindLabel(entry.entityType);
  const meta = (entry: Entry) => [kindLabel(entry.entityType), project(entry.projectId || entry.scope), entry.agentKey, entry.updatedAt && day(entry.updatedAt)].filter(Boolean).join(' · ');

  async function load(more = false, policy = false) {
    timer.clear();
    const current = ++epoch, prev = more ? ui.page() : null;
    set({ busy: true, error: '', menu: '' });
    try {
      if (policy) {
        const result = await props.send(policyPath) as { enabled: boolean };
        if (epoch !== current) return;
        if (typeof result?.enabled !== 'boolean') throw new Error('invalid_policy');
        set('enabled', result.enabled);
      }
      const data = await props.send(memoryPath(ui.kind(), { ...filter(), offset: prev?.items.length })) as MemoryPage;
      if (epoch !== current) return;
      if (!Array.isArray(data?.items) || !Array.isArray(data.projects) || !Array.isArray(data.agents) || !Number.isInteger(data.total)) throw new Error('invalid_page');
      const items = prev ? [...prev.items, ...data.items] : data.items;
      if (prev && (data.total !== prev.total || !data.items.length || new Set(items.map(i => `${i.entityType}:${i.id}`)).size !== items.length)) return void load();
      set('page', { ...data, items });
    } catch {
      if (epoch === current) set('error', t('common.unavailable'));
    } finally { if (epoch === current) set('busy', false); }
  }
  effect(() => {
    const visible = props.active;
    untracked(() => {
      if (visible && !ui.entry() && !ui.report()) void load(false, true);
      if (!visible) { epoch++; timer.clear(); set('busy', false); }
    });
  });
  cleanup(() => { epoch++; timer.clear(); });
  function change(patch: Partial<ReturnType<typeof set.peek>>, defer = false) {
    ++epoch;
    set({ ...patch, page: null, menu: '', error: '', busy: true });
    if (defer) timer.schedule(() => { void load(); }, 250);
    else void load();
  }
  async function perform(fn: (current: () => boolean) => Promise<void>, write = false) {
    if (ui.busy()) return;
    const id = ++epoch;
    set({ busy: true, error: '', menu: '' });
    try { await fn(() => id === epoch); }
    catch { if (id === epoch) set('error', t(write ? 'insights.memory.stale' : 'insights.memory.unavailable')); }
    finally { if (id === epoch) set('busy', false); }
  }
  const toggle = (enabled: boolean) => perform(async current => {
    const result = await props.send(policyPath, 'POST', { enabled }) as { enabled: boolean };
    if (result?.enabled !== enabled) throw new Error('policy_not_applied');
    if (current()) set('enabled', enabled);
  }, true);
  const select = (item: Entry) => perform(async current => {
    const entry = item.status === 'forgotten' || item.revision === 0 ? item
      : { ...item, ...(await props.send(detailPath(item)) as { record: Entry }).record };
    if (current()) set({ entry, body: entry.body ?? entry.progress ?? '', title: entry.title ?? '', state: entry.status ?? 'open', locked: entry.lockedFields ?? [], confirming: false });
  });
  function back() { set({ entry: null, body: '', title: '', report: '', copied: false, confirming: false, error: '' }); }
  const save = (entry: Entry, forget = false) => perform(async current => {
    const patch = entry.entityType === 'matter'
      ? { title: ui.title().trim(), progress: ui.body().trim(), status: ui.state(), lockedFields: ui.locked(), projectId: entry.projectId }
      : { body: ui.body().trim(), scope: entry.scope };
    await updateEntry(props.send, entry, patch, forget ? 'forget' : entry.status === 'forgotten' ? 'restore' : undefined);
    if (current()) {
      back();
      set({ page: null, status: forget ? '' : ui.state() === 'forgotten' ? '' : ui.status() });
      void load();
    }
  }, true);
  const generate = () => perform(async current => {
    const text = await reportText(props.send, filter(), ui.page()!, [ui.project() && project(ui.project()), rangeTitle()].filter(Boolean).join(' · '), t('insights.memory.remaining'));
    if (current()) set('report', text);
  });
  const labels = computed(() => ui.menu() === 'project' ? ['', ...ui.page()?.projects ?? []] : ['', ...ui.page()?.agents ?? []]);
  const options = computed(() => ui.kind() === 'matter' ? ['', ...statuses] : ['', 'forgotten']);
  const detail = () => !!ui.entry() || !!ui.report();
  return <View testID="usage-memory" style={{ backgroundColor: token('card'), borderRadius: 22, borderWidth: 0.5, borderColor: token('border'), padding: platform.desktop ? 20 : 15, gap: 10, minWidth: 0 }}>
    <View class={row}>
      <If when={detail()}><Button testID="memory-back" class={quiet} style={chip(false)} disabled={ui.busy()} accessibilityLabel={t('insights.memory.back')} onPress={back}><Icon name="arrow-left-s" size={18} /></Button></If>
      <Text class="text-foreground font-semibold flex-1" style={{ fontSize: 16 }}>{t('insights.memory.title')}</Text>
      <If when={!detail()}>
        <Button class={quiet} style={chip(ui.search())} testID="memory-search" accessibilityLabel={t('insights.memory.search')} onPress={() => { set('search', !ui.search()); if (!ui.search() && ui.q()) change({ q: '' }); }}><Icon name="search" size={16} /></Button>
        <Button class={quiet} style={chip(false)} disabled={ui.busy()} accessibilityLabel={t('sidebarFilesTree.actions.refreshTitle')} onPress={() => { void load(false, true); }}><Icon name="refresh" size={15} /></Button>
        <If when={ui.enabled() !== null}><SettingsSwitch testID="memory-switch" accessibilityLabel={t('insights.memory.title')} checked={ui.enabled() === true} disabled={ui.busy()} onChange={value => { void toggle(value); }} /></If>
      </If>
    </View>
    <If when={!!ui.error()}><Text testID="memory-error" class="text-sm text-destructive">{ui.error()}</Text></If>
    <If when={!!ui.report()}>
      <Text class="text-foreground text-sm">{ui.report()}</Text>
      <Button class={quiet} style={chip(true)} onPress={() => { void perform(async current => { await Clipboard.writeText(ui.report()); if (current()) set('copied', true); }); }}><Text class="text-foreground">{t(ui.copied() ? 'insights.memory.copied' : 'contextSidebar.actions.copy')}</Text></Button>
    </If>
    <If when={ui.entry()}>{entry => <>
      <Text class={small}>{meta(entry())}</Text>
      <If when={entry().entityType === 'summary'} else={<>
        <If when={entry().entityType === 'matter'}>
          <Input class={field} value={ui.title()} placeholder={t('insights.memory.name')} onChange={e => set('title', e.value)} />
          <View class={`${row} flex-wrap`}><Each of={statuses} key={s => s}>{s => <Button class={quiet} style={chip(ui.state() === s())} testID={`memory-state-${s()}`} onPress={() => set('state', s())}><Text class="text-sm text-foreground">{statusLabel(s())}</Text></Button>}</Each></View>
        </If>
        <Input testID="memory-text" multiline class={field} style={{ minHeight: 96 }} value={ui.body()} placeholder={t(entry().entityType === 'matter' ? 'insights.memory.progress' : 'insights.memory.title')} onChange={e => set('body', e.value)} />
        <If when={entry().entityType === 'matter'}><View class={`${row} flex-wrap`}>
          <Each of={['title','progress','status']} key={k => k}>{k => <Button class={`${row} ${quiet}`} style={chip(ui.locked().includes(k()))} onPress={() => set('locked', prev => prev.includes(k()) ? prev.filter(x => x !== k()) : [...prev, k()])}>
            <Text class={small}>{t(ui.locked().includes(k()) ? 'insights.memory.unlock' : 'insights.memory.lock')} · {k() === 'title' ? t('insights.memory.name') : k() === 'progress' ? t('insights.memory.progress') : statusLabel(ui.state())}</Text>
          </Button>}</Each>
        </View></If>
        <If when={ui.confirming()}><Text class={small}>{t('insights.memory.confirm')}</Text></If>
        <View class={row}>
          <If when={entry().entityType === 'memory' && entry().status !== 'forgotten' && entry().revision > 0}><Button class={quiet} style={chip(false)} testID="memory-forget" disabled={ui.busy()} onPress={() => { if (ui.confirming()) void save(entry(), true); else set('confirming', true); }}><Text class="text-destructive text-sm">{t('insights.memory.forget')}</Text></Button></If>
          <View class="flex-1" />
          <Button class={quiet} style={chip(false)} disabled={ui.busy()} onPress={back}><Text class={small}>{t('sessions.scheduledTasks.editor.actions.cancel')}</Text></Button>
          <Button testID="memory-save" class="rounded-lg items-center justify-center px-4 bg-secondary active:bg-accent" style={{ minHeight: height }} disabled={ui.busy() || !(entry().entityType === 'matter' ? ui.title() : ui.body()).trim()} onPress={() => { void save(entry()); }}><Text class="text-foreground text-sm font-medium">{t(entry().status === 'forgotten' ? 'insights.memory.restore' : 'sessions.scheduledTasks.editor.actions.save')}</Text></Button>
        </View>
      </>}>
        <Text class="text-foreground text-sm">{entry().conclusions?.join('\n')}</Text>
        <If when={!!entry().remaining?.length}><Text class={small}>{t('insights.memory.remaining')}</Text><Text class="text-foreground text-sm">{entry().remaining?.join('\n')}</Text></If>
      </If>
      <If when={sourceLinks(entry()).length > 0}><Text class={small}>{t('insights.memory.source')}</Text></If>
      <Each of={sourceLinks(entry())} key={s => s.catalogSid || s.sid}>{ref => <Button class={`${row} rounded-lg hover:bg-accent active:bg-accent`} style={{ minHeight: height }} onPress={() => { void perform(async () => { if (!await props.openSource(ref())) throw new Error('missing'); }); }}>
        <Icon name="chat-new" size={15}/><Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>{props.sourceTitle(ref()) || t('mobile.sessions.untitled')}</Text><Icon name="arrow-right-s" size={16}/>
      </Button>}</Each>
    </>}</If>
    <If when={!detail() && ui.enabled() !== null}>
      <View class={`${row} flex-wrap`}><Each of={kinds} key={k => k}>{k => <Button testID={`memory-kind-${k()}`} class={quiet} style={chip(ui.kind() === k())} onPress={() => change({ kind: k(), status: '', agent: '', shift: 0 })}><Text class={ui.kind() === k() ? 'text-sm text-foreground font-medium' : 'text-sm text-muted-foreground'}>{kindLabel(k())}</Text></Button>}</Each></View>
      <If when={ui.search()}><Input testID="memory-query" class={field} placeholder={t('insights.memory.search')} value={ui.q()} onChange={e => change({ q: e.value }, true)} /></If>
      <View class={`${row} flex-wrap`}>
        <Button class={`${row} ${quiet}`} style={chip(ui.menu() === 'project')} onPress={() => set('menu', ui.menu() === 'project' ? '' : 'project')}><Text class={small} style={{ maxWidth: 180, numberOfLines: 1 }}>{project(ui.project())}</Text><Icon name="arrow-down-s" size={13}/></Button>
        <If when={ui.kind() === 'memory' && !!ui.page()?.agents.length}><Button class={quiet} style={chip(ui.menu() === 'agent')} onPress={() => set('menu', ui.menu() === 'agent' ? '' : 'agent')}><Text class={small}>{ui.agent() || t('insights.memory.agent')}</Text></Button></If>
        <If when={ui.kind() === 'memory' || ui.kind() === 'matter'}>
          <Each of={options()} key={v => `s-${v}`}>{v => <Button class={quiet} style={chip(ui.status() === v())} onPress={() => change({ status: v() })}><Text class={small}>{statusLabel(v()) || t('insights.memory.all')}</Text></Button>}</Each>
          <If when={ui.kind() === 'memory' && ui.status() !== 'forgotten' || ui.kind() === 'matter' && !!ui.project() && ui.project() !== 'account'}><Button class={quiet} style={chip(false)} accessibilityLabel={t('insights.memory.new')} onPress={() => { void select({ entityType: ui.kind() === 'memory' ? 'memory' : 'matter', id: operationId(), revision: 0, scope: ui.project() || 'account', projectId: ui.project() }); }}><Icon name="add" size={16}/></Button></If>
        </If>
        <If when={ui.kind() === 'summary'}>
          <Each of={ranges} key={v => v}>{v => <Button class={quiet} style={chip(ui.unit() === v())} onPress={() => change({ unit: v(), shift: 0 })}><Text class={small}>{t(`insights.memory.${v()}`)}</Text></Button>}</Each>
          <View class={row}><Button class={quiet} style={chip(false)} onPress={() => change({ shift: ui.shift()-1 })}><Icon name="arrow-left-s" size={15}/></Button><Text class={small}>{rangeTitle()}</Text><Button class={quiet} style={chip(false)} disabled={!ui.shift()} onPress={() => change({ shift: ui.shift()+1 })}><Icon name="arrow-right-s" size={15}/></Button></View>
          <Button class={quiet} style={chip(true)} disabled={!ui.page()?.total || ui.page()?.partial || ui.busy()} onPress={() => { void generate(); }}><Text class={small}>{t('insights.memory.report')}</Text></Button>
        </If>
      </View>
      <If when={!!ui.menu()}><View class={`${row} flex-wrap`}><Each of={labels()} key={v => `id-${v}`}>{v => <Button class={quiet} style={chip(false)} onPress={() => change(ui.menu() === 'project' ? { project: v() } : { agent: v() })}><Text class="text-sm text-foreground">{ui.menu() === 'project' ? project(v()) : v() || t('insights.memory.all')}</Text></Button>}</Each></View></If>
      <If when={ui.page()?.partial}><Text class={small}>{t('insights.memory.partial')}</Text></If>
      <If when={!ui.busy() && !ui.error() && ui.page()?.total === 0 && !ui.page()?.partial}><Text class={small}>{t('insights.memory.empty')}</Text></If>
      <Each of={ui.page()?.items ?? []} key={item => `${item.entityType}:${item.id}`}>{item => <Button class="gap-1.5 rounded-lg hover:bg-accent active:bg-accent px-2 py-2" testID="memory-record" disabled={ui.busy()} onPress={() => { void select(item()); }}>
        <View class={row}><Text class="flex-1 text-sm text-foreground font-medium" style={{ numberOfLines: 2 }}>{headline(item())}</Text><If when={item().entityType === 'matter'}><Text class={small}>{statusLabel(item().status)}</Text></If></View>
        <If when={item().entityType === 'matter' && !!item().preview}><Text class="text-sm text-muted-foreground" style={{ numberOfLines: 2 }}>{item().preview}</Text></If>
        <Text class={small} style={{ numberOfLines: 1 }}>{meta(item())}</Text>
      </Button>}</Each>
      <If when={(ui.page()?.total ?? 0) > (ui.page()?.items.length ?? 0)}><Button class={quiet} style={chip(false)} disabled={ui.busy()} onPress={() => { void load(true); }}><Text class={small}>{t('insights.memory.more')}</Text></Button></If>
    </If>
    <If when={ui.busy()}><Text class={small}>{t('common.loading')}</Text></If>
  </View>;
}
