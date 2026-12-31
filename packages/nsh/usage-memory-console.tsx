import {
  cleanup,
  computed,
  effect,
  platform,
  Scroll,
  Text,
  untracked,
  View,
  type TextStyle,
  type ViewStyle,
} from 'nsh';
import { Button } from 'nsh/base';
import { colorScheme } from './appearance-colors';
import { DESKTOP_BTN_TRANSITION, DesktopModalOverlay, DesktopSpinner } from './desktop-motion';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopGlassSegmentThumbStyle,
  desktopGlassSegmentTrackStyle,
  desktopHeaderBarStyle,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import { createStore } from './kit';
import { NativeSheet } from './native-sheet';
import type { SettingsRequest } from './settings-protocol';
import {
  filterRuns,
  formatRunDuration,
  formatRunTime,
  runsPath,
  runStateGroup,
  type KnowledgeRun,
  type RunConsumer,
  type RunsPage,
  type RunState,
  type RunStateGroup,
  type Source,
} from './usage-memory-core';

const isAndroid = platform.os === 'android';
const ROW: ViewStyle = { flexDirection: 'row', alignItems: 'center' };
const ROW_BETWEEN: ViewStyle = { ...ROW, justifyContent: 'space-between' };
const ROW_WRAP: ViewStyle = { ...ROW, flexWrap: 'wrap' };
const CENTER: ViewStyle = { alignItems: 'center', justifyContent: 'center' };
const TABULAR: TextStyle = { fontVariant: ['tabular-nums'] };
const ONE_LINE: TextStyle = { numberOfLines: 1, textOverflow: 'ellipsis' };
const MONO: TextStyle = {
  fontFamily: platform.os === 'ios' || platform.os === 'macos' ? 'Menlo' : 'monospace',
  fontVariant: ['tabular-nums'],
};

const CONSUMERS: readonly (RunConsumer | 'all')[] = ['all', 'memory', 'matter', 'summary'];
const STATE_GROUPS: readonly RunStateGroup[] = ['all', 'active', 'done', 'attention', 'ended'];
const RUNS_PAGE_SIZE = 50;

const txt = (size: number, color: string, extra?: TextStyle): TextStyle => ({
  fontSize: isAndroid ? Math.max(10, Math.round(size * 0.9 * 2) / 2) : size,
  color,
  ...extra,
});

function consolePalette(desktop: boolean) {
  const dark = desktop ? desktopPalette().dark : colorScheme() === 'dark';
  if (dark) {
    return {
      dark: true,
      l1: '#eef0f6',
      l2: 'rgba(238, 240, 246, 0.62)',
      l3: 'rgba(238, 240, 246, 0.38)',
      sep: 'rgba(255, 255, 255, 0.08)',
      fill: 'rgba(255, 255, 255, 0.055)',
      fill2: 'rgba(255, 255, 255, 0.095)',
      segThumb: 'rgba(255, 255, 255, 0.14)',
      segThumbShadow: '0 1px 4px rgba(0, 0, 0, 0.24)',
      wellBg: 'rgba(9, 13, 21, 0.72)',
      wellBd: 'rgba(255, 255, 255, 0.08)',
      rowHover: 'rgba(255, 255, 255, 0.045)',
      accent: '#3b9eff',
      accentText: '#68b5ff',
      accentBg: 'rgba(59, 158, 255, 0.16)',
      accentRing: 'rgba(59, 158, 255, 0.45)',
      good: '#45de6b',
      goodBg: 'rgba(69, 222, 107, 0.14)',
      warn: '#ffc73d',
      warnBg: 'rgba(255, 199, 61, 0.16)',
      crit: '#ff6b7a',
      critBg: 'rgba(255, 107, 122, 0.15)',
      purple: '#b68bff',
      purpleBg: 'rgba(182, 139, 255, 0.16)',
      teal: '#4ce8c2',
      tealBg: 'rgba(76, 232, 194, 0.14)',
    };
  }
  return {
    dark: false,
    l1: '#16181f',
    l2: 'rgba(22, 24, 31, 0.62)',
    l3: 'rgba(22, 24, 31, 0.42)',
    sep: 'rgba(15, 23, 42, 0.075)',
    fill: 'rgba(15, 23, 42, 0.045)',
    fill2: 'rgba(15, 23, 42, 0.08)',
    segThumb: '#ffffff',
    segThumbShadow: '0 1px 3px rgba(0, 0, 0, 0.11)',
    wellBg: 'rgba(241, 245, 251, 0.86)',
    wellBd: 'rgba(15, 23, 42, 0.08)',
    rowHover: 'rgba(15, 23, 42, 0.035)',
    accent: '#1677e5',
    accentText: '#0f63c4',
    accentBg: 'rgba(22, 119, 229, 0.11)',
    accentRing: 'rgba(22, 119, 229, 0.42)',
    good: '#16a34a',
    goodBg: 'rgba(22, 163, 74, 0.11)',
    warn: '#b45309',
    warnBg: 'rgba(245, 158, 11, 0.15)',
    crit: '#dc2626',
    critBg: 'rgba(220, 38, 38, 0.11)',
    purple: '#7c3aed',
    purpleBg: 'rgba(124, 58, 237, 0.11)',
    teal: '#0d9488',
    tealBg: 'rgba(13, 148, 136, 0.11)',
  };
}

/** Upgraded background automation Run Console (on-demand GET /runs). */
export function MemoryRunConsole(props: {
  open: () => boolean;
  desktop: boolean;
  embedded?: boolean;
  refreshTrigger?: () => number;
  send: SettingsRequest;
  projectName: (id: string) => string;
  sourceTitle: (ref: Source) => string;
  openSource: (ref: Source) => Promise<boolean>;
  onClose?: () => void;
}) {
  const pal = computed(() => consolePalette(props.desktop));
  const [st, set] = createStore({
    loading: false,
    loaded: false,
    error: '',
    jumpError: '',
    items: [] as KnowledgeRun[],
    total: 0,
    consumer: 'all' as RunConsumer | 'all',
    stateGroup: 'all' as RunStateGroup,
  });

  let epoch = 0;
  let lastRefreshTick = untracked(() => props.refreshTrigger?.() ?? 0);

  async function fetchRuns(more = false) {
    const id = ++epoch;
    const prevItems = more ? st.items() : [];
    set({ loading: true, error: '', jumpError: '' });
    try {
      const data = (await props.send(runsPath(RUNS_PAGE_SIZE, prevItems.length))) as RunsPage;
      if (epoch !== id) return;
      if (!data || !Array.isArray(data.items) || !Number.isInteger(data.total)) {
        throw new Error('invalid_runs');
      }
      const merged = more ? [...prevItems, ...data.items] : data.items;
      const deduped = new Map<string, KnowledgeRun>();
      for (const run of merged) deduped.set(run.jobId, run);
      set({
        items: [...deduped.values()],
        total: data.total,
        loaded: true,
      });
    } catch {
      if (epoch === id) set('error', t('common.unavailable'));
    } finally {
      if (epoch === id) set('loading', false);
    }
  }

  async function jumpToRunSession(run: KnowledgeRun) {
    const sid = run.catalogSid || run.sid;
    if (!sid) return;
    set('jumpError', '');
    try {
      const ok = await props.openSource({ sid: run.sid, catalogSid: run.catalogSid });
      if (!ok) throw new Error('missing');
      props.onClose?.();
    } catch {
      set('jumpError', t('insights.memory.unavailable'));
    }
  }

  effect(() => {
    const visible = props.open();
    untracked(() => {
      if (visible) {
        void fetchRuns(false);
      } else {
        epoch++;
        set({ loading: false, error: '', jumpError: '' });
      }
    });
  });

  effect(() => {
    const tick = props.refreshTrigger?.() ?? 0;
    if (tick !== lastRefreshTick) {
      lastRefreshTick = tick;
      if (untracked(() => props.open())) void fetchRuns(false);
    }
  });

  cleanup(() => {
    epoch++;
  });

  const stats = computed(() => {
    let active = 0;
    let done = 0;
    let attention = 0;
    let ended = 0;
    for (const run of st.items()) {
      const g = runStateGroup(run.state);
      if (g === 'active') active++;
      else if (g === 'done') done++;
      else if (g === 'attention') attention++;
      else ended++;
    }
    return { active, done, attention, ended };
  });

  const visibleRuns = computed(() => filterRuns(st.items(), st.consumer(), st.stateGroup()));
  const hasMore = computed(() => st.items().length < st.total());

  const consumerLabel = (c: RunConsumer | 'all') =>
    c === 'all'
      ? t('insights.memory.all')
      : c === 'memory'
        ? t('insights.memory.title')
        : c === 'matter'
          ? t('insights.memory.matter')
          : t('insights.memory.summary');

  const consumerTone = (c: RunConsumer) =>
    c === 'memory'
      ? { fg: pal().teal, bg: pal().tealBg }
      : c === 'matter'
        ? { fg: pal().accentText, bg: pal().accentBg }
        : { fg: pal().purple, bg: pal().purpleBg };

  const stateGroupLabel = (g: RunStateGroup) =>
    g === 'all'
      ? t('insights.memory.all')
      : g === 'active'
        ? t('insights.memory.console.active')
        : g === 'done'
          ? t('insights.memory.console.done')
          : g === 'attention'
            ? t('insights.memory.console.attention')
            : t('insights.memory.console.ended');

  const stateVisual = (state: RunState): { label: string; fg: string; bg: string; dot: string } => {
    const label = t(`insights.memory.console.state.${state}`);
    if (state === 'leased' || state === 'pending') {
      return { label, fg: pal().accentText, bg: pal().accentBg, dot: pal().accent };
    }
    if (state === 'committed') {
      return { label, fg: pal().good, bg: pal().goodBg, dot: pal().good };
    }
    if (state === 'retry_wait' || state === 'needs_review') {
      return { label, fg: pal().warn, bg: pal().warnBg, dot: pal().warn };
    }
    return { label, fg: pal().l3, bg: pal().fill2, dot: pal().l3 };
  };

  const renderContent = () => {
    const embedded = Boolean(props.embedded);
    const runRows = () => (
      <View style={{ paddingVertical: 6, paddingBottom: embedded ? 10 : 20 }}>
        <Each of={visibleRuns()} key={run => run.jobId}>
          {(run, index) => {
            const visual = computed(() => stateVisual(run().state));
            const cTone = computed(() => consumerTone(run().consumer));
            const duration = computed(() => formatRunDuration(run().createdAt, run().updatedAt));
            const modelLabel = computed(() =>
              [run().providerID, run().modelID].filter(Boolean).join('/'),
            );
            const sessionRef = computed<Source>(() => ({
              sid: run().sid,
              catalogSid: run().catalogSid,
            }));
            const sessionLabel = computed(
              () =>
                props.sourceTitle(sessionRef()) ||
                (run().sid ? run().sid.slice(0, 14) : ''),
            );

            return (
              <View
                testID={`memory-console-row-${index()}`}
                style={{
                  paddingHorizontal: props.desktop ? 14 : 12,
                  paddingVertical: 10,
                  borderTopWidth: index() === 0 ? 0 : 0.5,
                  borderTopColor: pal().sep,
                  gap: 6,
                }}
              >
                {/* Row Line 1: Timestamp + Status + Consumer + Project + Duration */}
                <View style={{ ...ROW_BETWEEN, gap: 8 }}>
                  <View style={{ ...ROW_WRAP, gap: 6, flex: 1, minWidth: 0 }}>
                    <Text style={txt(11, pal().l3, { ...MONO })}>
                      {formatRunTime(run().updatedAt || run().createdAt)}
                    </Text>

                    {/* Status Pill */}
                    <View
                      style={{
                        height: 19,
                        paddingHorizontal: 7,
                        borderRadius: 6,
                        backgroundColor: visual().bg,
                        ...ROW,
                        gap: 4,
                        ...CENTER,
                      }}
                    >
                      <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: visual().dot }} />
                      <Text style={txt(10.5, visual().fg, { fontWeight: '600' })}>{visual().label}</Text>
                    </View>

                    {/* Consumer Pill */}
                    <View
                      style={{
                        height: 19,
                        paddingHorizontal: 7,
                        borderRadius: 6,
                        backgroundColor: cTone().bg,
                        ...CENTER,
                      }}
                    >
                      <Text style={txt(10.5, cTone().fg, { fontWeight: '600' })}>
                        {consumerLabel(run().consumer)}
                      </Text>
                    </View>

                    <If when={Boolean(run().projectId)}>
                      <Text style={txt(11.5, pal().l1, { fontWeight: '500', flexShrink: 1, ...ONE_LINE })}>
                        {props.projectName(run().projectId)}
                      </Text>
                    </If>
                  </View>

                  <If when={Boolean(duration())}>
                    <Text style={txt(11, pal().l3, { ...MONO, flexShrink: 0 })}>{duration()}</Text>
                  </If>
                </View>

                {/* Row Line 2: Technical Trace Tokens + Clickable Session Jump */}
                <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 6 }}>
                  <View style={{ ...ROW_WRAP, gap: 6, flex: 1, minWidth: 0 }}>
                    <If when={Boolean(run().stage)}>
                      <View
                        style={{
                          height: 19,
                          paddingHorizontal: 6,
                          borderRadius: 5,
                          backgroundColor: pal().fill2,
                          ...CENTER,
                        }}
                      >
                        <Text style={txt(10.5, pal().l2, { ...MONO })}>{run().stage}</Text>
                      </View>
                    </If>

                    <If when={Boolean(modelLabel())}>
                      <View
                        style={{
                          height: 19,
                          paddingHorizontal: 6,
                          borderRadius: 5,
                          backgroundColor: pal().fill,
                          borderWidth: 0.5,
                          borderColor: pal().sep,
                          ...CENTER,
                        }}
                      >
                        <Text style={txt(10.5, pal().l2, { ...MONO, maxWidth: 190, ...ONE_LINE })}>
                          {modelLabel()}
                        </Text>
                      </View>
                    </If>

                    <If when={run().attempt > 1 || run().retryCount > 0}>
                      <Text style={txt(10.5, run().retryCount > 0 ? pal().warn : pal().l3, { ...MONO })}>
                        {[
                          run().attempt > 1 ? t('insights.memory.console.attempt', { count: run().attempt }) : '',
                          run().retryCount > 0 ? t('insights.memory.console.retries', { count: run().retryCount }) : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </Text>
                    </If>

                    <Text style={txt(10.5, pal().l3, { ...MONO })}>{run().jobId.slice(0, 10)}</Text>
                  </View>

                  <If when={Boolean(run().sid || run().catalogSid)}>
                    <Button
                      testID={`memory-console-session-${index()}`}
                      accessibilityLabel={t('insights.memory.console.openSession')}
                      style={{
                        height: 22,
                        paddingHorizontal: 8,
                        borderRadius: 999,
                        backgroundColor: pal().accentBg,
                        ...ROW,
                        gap: 4,
                        ...CENTER,
                      }}
                      hoverStyle={props.desktop ? { backgroundColor: pal().fill2 } : undefined}
                      onPress={() => void jumpToRunSession(run())}
                    >
                      <Icon name="chat-1" size={11} color={pal().accentText} />
                      <Text
                        style={txt(11, pal().accentText, {
                          fontWeight: '500',
                          maxWidth: props.desktop ? 170 : 120,
                          ...ONE_LINE,
                        })}
                      >
                        {sessionLabel()}
                      </Text>
                      <Icon name="arrow-right-up" size={11} color={pal().accentText} />
                    </Button>
                  </If>
                </View>
              </View>
            );
          }}
        </Each>

        <If when={hasMore()}>
          <View style={{ alignItems: 'center', paddingVertical: 10 }}>
            <Button
              testID="memory-console-load-more"
              disabled={st.loading()}
              style={{
                height: 28,
                paddingHorizontal: 14,
                borderRadius: 999,
                backgroundColor: pal().fill2,
                ...CENTER,
              }}
              onPress={() => void fetchRuns(true)}
            >
              <Text style={txt(11.5, pal().l2, { fontWeight: '500', ...TABULAR })}>
                {`${t('insights.memory.more')} (${st.items().length}/${st.total()})`}
              </Text>
            </Button>
          </View>
        </If>
      </View>
    );

    return (
      <View
        testID="memory-console-dialog"
        style={embedded ? { flexDirection: 'column' } : { flex: 1, minHeight: 0, flexDirection: 'column' }}
      >
        {/* Console Title Bar (standalone modal/sheet only; embedded mode uses SettingsGroup label) */}
        <If when={!embedded}>
          <View
            style={
              props.desktop
                ? desktopHeaderBarStyle(50)
                : {
                    ...ROW_BETWEEN,
                    paddingHorizontal: 16,
                    paddingTop: 12,
                    paddingBottom: 12,
                    borderBottomWidth: 0.5,
                    borderBottomColor: pal().sep,
                    gap: 10,
                  }
            }
          >
            <View style={{ ...ROW, gap: 9, flex: 1, minWidth: 0 }}>
              <View
                style={{
                  width: 26,
                  height: 26,
                  borderRadius: 8,
                  backgroundColor: pal().wellBg,
                  borderWidth: 0.5,
                  borderColor: pal().wellBd,
                  ...CENTER,
                }}
              >
                <Icon name="terminal-window" size={13} color={pal().teal} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                <View style={{ ...ROW, gap: 7 }}>
                  <Text style={txt(props.desktop ? 13.5 : 15, pal().l1, { fontWeight: '600', ...ONE_LINE })}>
                    {t('insights.memory.console.title')}
                  </Text>
                  <If when={st.loaded()}>
                    <View
                      style={{
                        height: 19,
                        paddingHorizontal: 7,
                        borderRadius: 999,
                        backgroundColor: stats().active > 0 ? pal().accentBg : pal().fill2,
                        ...ROW,
                        gap: 4,
                        ...CENTER,
                      }}
                    >
                      <View
                        style={{
                          width: 5,
                          height: 5,
                          borderRadius: 2.5,
                          backgroundColor: stats().active > 0 ? pal().accent : pal().l3,
                        }}
                      />
                      <Text
                        style={txt(10.5, stats().active > 0 ? pal().accentText : pal().l2, {
                          fontWeight: '600',
                          ...TABULAR,
                        })}
                      >
                        {String(st.total())}
                      </Text>
                    </View>
                  </If>
                </View>
              </View>
            </View>

            <View style={{ ...ROW, gap: 6 }}>
              <Button
                testID="memory-console-refresh"
                disabled={st.loading()}
                accessibilityLabel={t('usageInsights.actions.retry')}
                style={
                  props.desktop
                    ? desktopIconButtonStyle('ghost', 'sm')
                    : { width: 30, height: 30, borderRadius: 15, backgroundColor: pal().fill, ...CENTER }
                }
                hoverStyle={props.desktop ? desktopIconButtonHoverStyle('ghost') : undefined}
                activeStyle={props.desktop ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
                onPress={() => void fetchRuns(false)}
              >
                <If when={st.loading()} else={<Icon name="refresh" size={14} color={pal().l2} />}>
                  <DesktopSpinner name="loader-4" size={14} color={pal().l3} />
                </If>
              </Button>
              <If when={Boolean(props.onClose)}>
                <Button
                  testID="memory-console-close"
                  accessibilityLabel={t('insights.memory.back')}
                  style={
                    props.desktop
                      ? desktopIconButtonStyle('ghost', 'sm')
                      : { width: 30, height: 30, borderRadius: 15, backgroundColor: pal().fill, ...CENTER }
                  }
                  hoverStyle={props.desktop ? desktopIconButtonHoverStyle('ghost') : undefined}
                  activeStyle={props.desktop ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
                  onPress={() => props.onClose?.()}
                >
                  <Icon name="close" size={15} color={pal().l2} />
                </Button>
              </If>
            </View>
          </View>
        </If>

        {/* Console Controls: Consumer Segment + State Telemetry Filter (+ inline refresh in embedded mode) */}
        <View
          style={{
            paddingHorizontal: props.desktop ? 15 : 14,
            paddingVertical: 11,
            gap: 8,
            borderBottomWidth: 0.5,
            borderBottomColor: props.desktop ? desktopGlassDividerColor() : pal().sep,
          }}
        >
          <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 8 }}>
            {/* Consumer segmented control */}
            <View
              style={
                props.desktop
                  ? { ...desktopGlassSegmentTrackStyle(999), padding: 2, gap: 2 }
                  : { ...ROW, padding: 2, borderRadius: 10, backgroundColor: pal().fill2, gap: 1 }
              }
            >
              <Each of={CONSUMERS} key={c => c}>
                {c => {
                  const active = computed(() => st.consumer() === c());
                  return (
                    <Button
                      testID={`memory-console-consumer-${c()}`}
                      accessibilityState={{ selected: active() }}
                      style={
                        props.desktop
                          ? {
                              height: 24,
                              paddingHorizontal: 10,
                              borderRadius: 999,
                              ...(active()
                                ? desktopGlassSegmentThumbStyle(999)
                                : { backgroundColor: 'transparent', borderWidth: 0.5, borderColor: 'transparent' }),
                              ...CENTER,
                              ...DESKTOP_BTN_TRANSITION,
                            }
                          : {
                              height: 26,
                              paddingHorizontal: 10,
                              borderRadius: 8,
                              backgroundColor: active() ? pal().segThumb : 'transparent',
                              ...(isAndroid || !active() ? {} : { boxShadow: pal().segThumbShadow }),
                              ...CENTER,
                            }
                      }
                      hoverStyle={props.desktop && !active() ? { backgroundColor: desktopGlassHoverFill() } : undefined}
                      onPress={() => set('consumer', c())}
                    >
                      <Text style={txt(11.5, active() ? pal().l1 : pal().l2, { fontWeight: active() ? '600' : '500' })}>
                        {consumerLabel(c())}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>

            <View style={{ ...ROW, gap: 6, flexShrink: 1 }}>
              {/* State filter pills with inline counts */}
              <Scroll horizontal bounces={false} scrollbar={false} scrollsToTop={false} style={{ flexShrink: 1 }}>
                <View style={{ ...ROW, gap: 5 }}>
                  <Each of={STATE_GROUPS} key={g => g}>
                    {g => {
                      const active = computed(() => st.stateGroup() === g());
                      const count = computed(() => {
                        const s = stats();
                        if (g() === 'all') return st.items().length;
                        if (g() === 'active') return s.active;
                        if (g() === 'done') return s.done;
                        if (g() === 'attention') return s.attention;
                        return s.ended;
                      });
                      const dotColor = () =>
                        g() === 'active'
                          ? pal().accent
                          : g() === 'done'
                            ? pal().good
                            : g() === 'attention'
                              ? pal().warn
                              : pal().l3;
                      return (
                        <Button
                          testID={`memory-console-state-${g()}`}
                          accessibilityState={{ selected: active() }}
                          style={{
                            height: 25,
                            paddingHorizontal: 9,
                            borderRadius: 999,
                            borderWidth: 0.5,
                            borderColor: active() ? pal().accentRing : pal().sep,
                            backgroundColor: active() ? pal().accentBg : pal().fill,
                            ...ROW,
                            gap: 4,
                            ...CENTER,
                          }}
                          onPress={() => set('stateGroup', g())}
                        >
                          <If when={g() !== 'all'}>
                            <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: dotColor() }} />
                          </If>
                          <Text style={txt(11, active() ? pal().accentText : pal().l2, { fontWeight: active() ? '600' : '500' })}>
                            {stateGroupLabel(g())}
                          </Text>
                          <Text style={txt(10.5, active() ? pal().accentText : pal().l3, { ...TABULAR })}>
                            {String(count())}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </Scroll>

              <If when={embedded}>
                <Button
                  testID="memory-console-refresh"
                  disabled={st.loading()}
                  accessibilityLabel={t('usageInsights.actions.retry')}
                  style={
                    props.desktop
                      ? desktopIconButtonStyle('ghost', 'sm')
                      : { width: 26, height: 26, borderRadius: 13, backgroundColor: pal().fill, ...CENTER }
                  }
                  hoverStyle={props.desktop ? desktopIconButtonHoverStyle('ghost') : undefined}
                  activeStyle={props.desktop ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
                  onPress={() => void fetchRuns(false)}
                >
                  <If when={st.loading()} else={<Icon name="refresh" size={13} color={pal().l2} />}>
                    <DesktopSpinner name="loader-4" size={13} color={pal().l3} />
                  </If>
                </Button>
              </If>
            </View>
          </View>
        </View>

        {/* Console Log Stream Body */}
        <View style={embedded ? { padding: props.desktop ? 14 : 12 } : { flex: 1, minHeight: 0, padding: props.desktop ? 14 : 12 }}>
          <If when={Boolean(st.error() || st.jumpError())}>
            <View
              role="alert"
              style={{
                ...ROW_BETWEEN,
                gap: 8,
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderRadius: 10,
                backgroundColor: pal().critBg,
                marginBottom: 10,
              }}
            >
              <Text testID="memory-console-error" style={txt(12, pal().crit, { flex: 1 })}>
                {st.error() || st.jumpError()}
              </Text>
              <If when={Boolean(st.error())}>
                <Button
                  style={{ paddingHorizontal: 9, paddingVertical: 3, borderRadius: 7, backgroundColor: pal().fill2 }}
                  onPress={() => void fetchRuns(false)}
                >
                  <Text style={txt(11.5, pal().l1, { fontWeight: '600' })}>{t('usageInsights.actions.retry')}</Text>
                </Button>
              </If>
            </View>
          </If>

          {/* Recessed Console Viewport */}
          <View
            style={{
              ...(embedded ? { minHeight: 132 } : { flex: 1, minHeight: 0 }),
              borderRadius: 14,
              borderWidth: 0.5,
              borderColor: pal().wellBd,
              backgroundColor: pal().wellBg,
              overflow: 'hidden',
            }}
          >
            <If when={st.loading() && !st.loaded()}>
              <View style={embedded ? { minHeight: 132, ...CENTER } : { flex: 1, ...CENTER }}>
                <DesktopSpinner name="loader-4" size={18} color={pal().l3} />
              </View>
            </If>

            <If when={st.loaded() && visibleRuns().length === 0 && !st.error()}>
              <View style={embedded ? { minHeight: 132, paddingHorizontal: 24, ...CENTER, gap: 8 } : { flex: 1, paddingHorizontal: 24, ...CENTER, gap: 8 }}>
                <Icon name="terminal" size={20} color={pal().l3} />
                <Text style={txt(13, pal().l3, { textAlign: 'center' })}>{t('insights.memory.console.empty')}</Text>
              </View>
            </If>

            <If when={visibleRuns().length > 0}>
              <If when={embedded} else={() => <Scroll class="flex-1">{runRows()}</Scroll>}>
                {runRows()}
              </If>
            </If>
          </View>
        </View>
      </View>
    );
  };

  if (props.embedded) {
    return renderContent();
  }

  if (props.desktop) {
    return (
      <DesktopModalOverlay open={props.open} onClose={() => props.onClose?.()} zIndex={94}>
        <View
          style={{
            ...desktopGlassModalStyle(20),
            width: '100%',
            maxWidth: 740,
            height: 548,
            maxHeight: 620,
            overflow: 'hidden',
          }}
        >
          <If when={props.open()}>{renderContent()}</If>
        </View>
      </DesktopModalOverlay>
    );
  }

  return (
    <NativeSheet
      open={props.open()}
      accessibilityLabel={t('insights.memory.console.title')}
      closeOnSwipe
      detents={[0.82, 1]}
      popupClass="bg-background"
      onOpenChange={e => {
        if (!e.open) props.onClose?.();
      }}
    >
      <If when={props.open()}>{renderContent()}</If>
    </NativeSheet>
  );
}
