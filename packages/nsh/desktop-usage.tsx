import {
  cleanup,
  colorScheme,
  computed,
  effect,
  Image,
  keymap,
  locale,
  platform,
  reduceMotion,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  windowSize,
  type ScrollRef,
  type ViewStyle,
} from 'nsh';
import { Button, Popover } from 'nsh/base';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import type { ProviderResult, UsageWindow } from '../ui/src/types/quota';
import type {
  UsageAnalyticsBucket,
  UsageAnalyticsCurrency,
  UsageAnalyticsGroupBy,
  UsageAnalyticsHeatmapCell,
  UsageAnalyticsRange,
  UsageAnalyticsSeriesItem,
} from '../ui/src/types/usageAnalytics';
import { nativeAppearance, nativeTimeFormat } from './appearance';
import { HeaderProviderLogo } from './chat-header-provider-logo';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
  desktopConfigureDisclosureLayout,
  DesktopSpinner,
} from './desktop-motion';
import {
  desktopCurrentDirectory,
  desktopOpenSettings,
  desktopState,
} from './desktop-state';
import {
  DESKTOP_GEOMETRY,
  desktopGlassActiveFill,
  desktopGlassCardStyle,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassPopoverStyle,
  desktopGlassSegmentThumbStyle,
  desktopGlassSegmentTrackStyle,
  desktopPalette,
} from './desktop-theme';
import { desktopLeftControlsClearance, DesktopWindowsWindowControls } from './desktop-titlebar';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { settingsPageLifetime } from './settings-controls';
import { usageValueLabel } from './settings-usage-core';
import { usageSemanticPalette, type UsagePalette } from './settings-usage-palette';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { app } from './state';
import {
  clampUsagePercent,
  createUsageInsightsController,
  formatInsightsCompact,
  formatInsightsCurrency,
  formatInsightsDelta,
  formatInsightsShare,
  type UsageInsightsSegment,
  type UsageInsightsState,
  type UsageLimitsFilter,
} from './usage-insights-core';

type DesktopQuotaAccount = NonNullable<NonNullable<ProviderResult['usage']>['accounts']>[number];

interface DesktopRankedWindow {
  key: string;
  label: string;
  window: UsageWindow;
  remainingPercent: number | null;
  usedPercent: number | null;
}

interface DesktopRankedProviderCard {
  result: ProviderResult;
  primaryWindows: DesktopRankedWindow[];
  accounts: DesktopQuotaAccount[];
  modelCount: number;
  minRemainingPercent: number | null;
  hasLowQuota: boolean;
  isMagpie: boolean;
}

function collectDesktopProviderWindows(result: ProviderResult): DesktopRankedWindow[] {
  const raw = result.usage?.windows ?? {};
  const entries = Object.entries(raw);
  const accounts = result.usage?.accounts ?? [];
  if (entries.length > 0) {
    const mapped: DesktopRankedWindow[] = entries.map(([key, win]) => ({
      key,
      label: win.label || key,
      window: win,
      remainingPercent: clampUsagePercent(win.remainingPercent),
      usedPercent: clampUsagePercent(win.usedPercent),
    }));
    if (accounts.length > 1) {
      const byLabel = new Map<string, DesktopRankedWindow>();
      for (const item of mapped) {
        const prev = byLabel.get(item.label);
        if (
          !prev ||
          (item.remainingPercent !== null &&
            (prev.remainingPercent === null || item.remainingPercent < prev.remainingPercent))
        ) {
          byLabel.set(item.label, item);
        }
      }
      return [...byLabel.values()];
    }
    return mapped;
  }

  if (accounts.length === 1) {
    return Object.entries(accounts[0].windows ?? {}).map(([key, win]) => ({
      key,
      label: win.label || key,
      window: win,
      remainingPercent: clampUsagePercent(win.remainingPercent),
      usedPercent: clampUsagePercent(win.usedPercent),
    }));
  }

  if (accounts.length > 1) {
    const tightest = new Map<string, DesktopRankedWindow>();
    for (const acc of accounts) {
      for (const [key, win] of Object.entries(acc.windows ?? {})) {
        const rem = clampUsagePercent(win.remainingPercent);
        const label = win.label || key;
        const prev = tightest.get(label);
        if (!prev || (rem !== null && (prev.remainingPercent === null || rem < prev.remainingPercent))) {
          tightest.set(label, {
            key,
            label,
            window: win,
            remainingPercent: rem,
            usedPercent: clampUsagePercent(win.usedPercent),
          });
        }
      }
    }
    return [...tightest.values()];
  }

  return [];
}

/** Rank configured quota providers by least remaining % first (urgency-first). */
export function rankDesktopQuotaProviders(results: readonly ProviderResult[]): DesktopRankedProviderCard[] {
  const cards: DesktopRankedProviderCard[] = [];
  for (const result of results) {
    if (!result.configured) continue;
    const primaryWindows = collectDesktopProviderWindows(result);
    const accounts = result.usage?.accounts ?? [];
    const unlimitedOnly =
      primaryWindows.length > 0 &&
      primaryWindows.every(
        w => w.window.valueLabel === '∞' && w.remainingPercent === null && w.usedPercent === null,
      ) &&
      accounts.length === 0;
    if (result.ok && unlimitedOnly) continue;

    let minRem: number | null = null;
    for (const w of primaryWindows) {
      if (w.remainingPercent !== null) {
        minRem = minRem === null ? w.remainingPercent : Math.min(minRem, w.remainingPercent);
      }
    }
    for (const acc of accounts) {
      for (const win of Object.values(acc.windows ?? {})) {
        const rem = clampUsagePercent(win.remainingPercent);
        if (rem !== null) {
          minRem = minRem === null ? rem : Math.min(minRem, rem);
        }
      }
    }

    cards.push({
      result,
      primaryWindows,
      accounts,
      modelCount: Object.keys(result.usage?.models ?? {}).length,
      minRemainingPercent: minRem,
      hasLowQuota: minRem !== null && minRem <= 20,
      isMagpie: result.source === 'magpie' || result.providerId.startsWith('magpie:'),
    });
  }

  cards.sort((a, b) => {
    if (a.minRemainingPercent !== null && b.minRemainingPercent !== null) {
      if (a.minRemainingPercent !== b.minRemainingPercent) {
        return a.minRemainingPercent - b.minRemainingPercent;
      }
    } else if (a.minRemainingPercent !== null) {
      return -1;
    } else if (b.minRemainingPercent !== null) {
      return 1;
    }
    return a.result.providerName.localeCompare(b.result.providerName);
  });

  return cards;
}

const TICK_COUNT = 32;
const rememberedDesktopUsageTab = signal<UsageInsightsSegment>('overview');

const intlLocale = () => (language() === 'system' ? locale() : language());
const quotaHelpers = createUsageQuotaHelpers({
  t,
  formatTimeForPreference: (timestamp, preference, options) =>
    formatTimeForLocale(timestamp, preference, intlLocale(), options),
  formatDateTimeForPreference: (timestamp, preference, options) =>
    new Date(timestamp).toLocaleString(intlLocale(), {
      ...options,
      hour12: options.hour ? (preference === '12h' ? true : preference === '24h' ? false : undefined) : options.hour12,
    }),
});

function alphaHex(color: string, alpha: number): string {
  const trimmed = color.trim();
  const clamped = Math.max(0, Math.min(1, alpha));
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
    const r = parseInt(trimmed.slice(1, 3), 16);
    const g = parseInt(trimmed.slice(3, 5), 16);
    const b = parseInt(trimmed.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${clamped.toFixed(3)})`;
  }
  const rgba = trimmed.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgba) {
    return `rgba(${rgba[1]}, ${rgba[2]}, ${rgba[3]}, ${clamped.toFixed(3)})`;
  }
  return trimmed;
}

function resolvePaletteTone(value: string | undefined, fallback: string): string {
  return value && value.trim() ? value : fallback;
}

function resolveQuotaToneColor(remainingPercent: number | null, palette: UsagePalette): string {
  const p = desktopPalette();
  if (remainingPercent === null) return p.primary;
  if (remainingPercent <= 15) return resolvePaletteTone(palette.critical, p.error);
  if (remainingPercent <= 35) return resolvePaletteTone(palette.warning, p.warning);
  return resolvePaletteTone(palette.safe, p.success);
}

function seriesColor(index: number, key?: string): string {
  const p = desktopPalette();
  if (key === '__other__') return alphaHex(p.mutedForeground, 0.7);
  const colors = [
    p.primary,
    p.info,
    p.success,
    p.warning,
    p.dark ? '#D087A8' : '#C24B8A',
  ];
  return colors[index % colors.length];
}

function heatmapCellColor(level: 0 | 1 | 2 | 3 | 4): string {
  const p = desktopPalette();
  if (level === 0) {
    return p.dark ? 'rgba(255, 255, 255, 0.065)' : 'rgba(15, 23, 42, 0.055)';
  }
  if (level === 1) return alphaHex(p.primary, p.dark ? 0.28 : 0.24);
  if (level === 2) return alphaHex(p.primary, p.dark ? 0.50 : 0.46);
  if (level === 3) return alphaHex(p.primary, p.dark ? 0.74 : 0.72);
  return p.primary;
}

function popoverTransition(origin: 'top left' | 'top right' = 'top left'): ViewStyle {
  return {
    transformOrigin: origin,
    transitionProperty: 'opacity, transform',
    transitionDuration: '140ms',
    transitionTimingFunction: 'ease-out',
  };
}

interface GlassSegmentOption<T extends string> {
  value: T;
  label: string;
  badge?: number | null;
  testID?: string;
}

function GlassSegmentedControl<T extends string>(props: {
  options: () => readonly GlassSegmentOption<T>[];
  value: () => T;
  onChange: (next: T) => void;
  size?: 'sm' | 'md';
  ariaLabel?: string;
}) {
  const p = () => desktopPalette();
  const isSmall = () => props.size === 'sm';
  return (
    <View
      role="tablist"
      accessibilityLabel={props.ariaLabel}
      style={desktopGlassSegmentTrackStyle(999)}
    >
      <Each of={props.options()} key={opt => opt.value}>
        {opt => {
          const active = computed(() => props.value() === opt().value);
          return (
            <Button
              testID={opt().testID}
              role="tab"
              accessibilityState={{ selected: active() }}
              style={{
                ...(active() ? desktopGlassSegmentThumbStyle(999) : { borderRadius: 999, backgroundColor: 'transparent' }),
                height: isSmall() ? 26 : 30,
                paddingHorizontal: isSmall() ? 10 : 14,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={active() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => props.onChange(opt().value)}
            >
              <Text
                style={{
                  fontSize: isSmall() ? 11.5 : 12.5,
                  fontWeight: active() ? '600' : '500',
                  color: active() ? p().foreground : p().mutedForeground,
                  letterSpacing: -0.1,
                }}
              >
                {opt().label}
              </Text>
              <If when={typeof opt().badge === 'number' && opt().badge! > 0}>
                <View
                  style={{
                    minWidth: 16,
                    height: 16,
                    paddingHorizontal: 5,
                    borderRadius: 999,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: active()
                      ? alphaHex(p().warning, 0.22)
                      : alphaHex(p().warning, 0.16),
                  }}
                >
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: '600',
                      color: p().warning,
                      fontVariant: ['tabular-nums'],
                    }}
                  >
                    {String(opt().badge)}
                  </Text>
                </View>
              </If>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

function GlassFilterPopover(props: {
  testID: string;
  label: string;
  activeLabel: () => string;
  hasSelection: () => boolean;
  items: () => Array<{ value: string; label: string }>;
  selectedValue: () => string;
  onSelect: (value: string) => void;
}) {
  const p = () => desktopPalette();
  const open = signal(false);
  return (
    <Popover
      open={open()}
      placement="bottom"
      align="start"
      offset={6}
      margin={8}
      closeOnEscape
      closeOnPressOutside
      onOpenChange={e => open.set(e.open)}
      popupStyle={{
        ...desktopGlassPopoverStyle(14),
        minWidth: 196,
        maxWidth: 280,
        maxHeight: 280,
        padding: 6,
        ...popoverTransition('top left'),
      }}
      popupStartingClass="opacity-0 scale-95"
      popupEndingClass="opacity-0 scale-95"
      trigger={
        <Button
          testID={props.testID}
          accessibilityLabel={props.label}
          style={{
            height: 32,
            maxWidth: 190,
            paddingHorizontal: 11,
            borderRadius: 999,
            borderWidth: 0,
            backgroundColor: props.hasSelection()
              ? alphaHex(p().primary, p().dark ? 0.18 : 0.12)
              : desktopGlassInsetFill(),
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={{
            backgroundColor: props.hasSelection()
              ? alphaHex(p().primary, p().dark ? 0.24 : 0.16)
              : desktopGlassHoverFill(),
          }}
          activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
          onPress={() => open.set(!open())}
        >
          <Text
            style={{
              fontSize: 12,
              fontWeight: '500',
              color: props.hasSelection() ? p().primary : p().foreground,
              flexShrink: 1,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          >
            {props.activeLabel()}
          </Text>
          <Icon
            name="arrow-down-s"
            size={13}
            color={props.hasSelection() ? p().primary : p().mutedForeground}
          />
        </Button>
      }
    >
      <Scroll style={{ maxHeight: 260 }}>
        <View style={{ gap: 2 }}>
          <Each of={props.items()} key={item => item.value || '__all__'}>
            {item => {
              const selected = computed(() => props.selectedValue() === item().value);
              return (
                <Button
                  style={{
                    minHeight: 30,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 9,
                    backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{
                    backgroundColor: selected() ? desktopGlassActiveFill() : desktopGlassHoverFill(),
                  }}
                  onPress={() => {
                    props.onSelect(item().value);
                    open.set(false);
                  }}
                >
                  <Text
                    style={{
                      flex: 1,
                      fontSize: 12.5,
                      fontWeight: selected() ? '600' : '400',
                      color: p().foreground,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {item().label}
                  </Text>
                  <If when={selected()}>
                    <Icon name="check" size={13} color={p().primary} />
                  </If>
                </Button>
              );
            }}
          </Each>
        </View>
      </Scroll>
    </Popover>
  );
}

function DeltaPill(props: { delta: () => number | null | undefined }) {
  const p = () => desktopPalette();
  const formatted = computed(() => formatInsightsDelta(props.delta()));
  const raw = () => props.delta() ?? 0;
  const isUp = () => raw() > 0;
  const isDown = () => raw() < 0;
  const fg = () => (isUp() ? p().warning : isDown() ? p().success : p().mutedForeground);
  const bg = () =>
    isUp()
      ? alphaHex(p().warning, 0.14)
      : isDown()
        ? alphaHex(p().success, 0.14)
        : desktopGlassInsetFill();

  return (
    <If when={!!formatted()}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 3,
          borderRadius: 999,
          paddingHorizontal: 7,
          paddingVertical: 2,
          backgroundColor: bg(),
        }}
      >
        <If when={isUp()}>
          <Icon name="arrow-up" size={10} color={fg()} />
        </If>
        <If when={isDown()}>
          <Icon name="arrow-down" size={10} color={fg()} />
        </If>
        <Text
          style={{
            fontSize: 10.5,
            fontWeight: '600',
            color: fg(),
            fontVariant: ['tabular-nums'],
          }}
        >
          {formatted() ?? ''}
        </Text>
      </View>
    </If>
  );
}

function GlassStackedBarChart(props: {
  buckets: () => UsageAnalyticsBucket[];
  series: () => UsageAnalyticsSeriesItem[];
  metric: () => 'cost' | 'tokens' | 'sessions' | 'turns';
  formatValue: (val: number) => string;
  emptyLabel: string;
  reveal: () => number;
  height?: number;
}) {
  const p = () => desktopPalette();
  const chartHeight = props.height ?? 168;
  const hoveredIdx = signal<number | null>(null);
  const hoveredSeriesKey = signal<string | null>(null);
  const soloSeriesKey = signal<string | null>(null);

  effect(() => {
    const list = props.series();
    const solo = soloSeriesKey();
    if (solo && !list.some(s => s.key === solo)) {
      soloSeriesKey.set(null);
    }
  });

  const activeFocusSeries = () => soloSeriesKey() ?? hoveredSeriesKey();

  const segmentValue = (bucket: UsageAnalyticsBucket, seriesKey: string): number => {
    const m = props.metric();
    if (seriesKey === 'total') {
      if (m === 'cost') return bucket.totalCostUsd;
      if (m === 'tokens') return bucket.totalTokens;
      if (m === 'sessions') return bucket.sessions;
      return bucket.turns;
    }
    const cell = bucket.breakdown?.[seriesKey];
    if (!cell) return 0;
    if (m === 'cost') return cell.costUsd;
    if (m === 'tokens') return cell.tokens;
    if (m === 'sessions') return cell.sessions;
    return cell.turns;
  };

  const bucketTotal = (bucket: UsageAnalyticsBucket): number => {
    const solo = soloSeriesKey();
    const sList = props.series();
    if (solo) return segmentValue(bucket, solo);
    if (sList.length === 0 || (sList.length === 1 && sList[0]?.key === 'total')) {
      return segmentValue(bucket, 'total');
    }
    let sum = 0;
    for (const s of sList) sum += segmentValue(bucket, s.key);
    return sum;
  };

  const visibleBuckets = computed(() => {
    const all = props.buckets();
    return all.length > 36 ? all.slice(all.length - 36) : all;
  });

  const maxBucketValue = computed(() => {
    let max = 0;
    for (const b of visibleBuckets()) {
      const v = bucketTotal(b);
      if (v > max) max = v;
    }
    return max;
  });

  const labelStep = computed(() => {
    const len = visibleBuckets().length;
    if (len > 20) return Math.ceil(len / 7);
    if (len > 10) return 2;
    return 1;
  });

  const hoveredBucket = computed(() => {
    const idx = hoveredIdx();
    if (idx === null) return null;
    return visibleBuckets()[idx] ?? null;
  });

  const hoveredBreakdown = computed(() => {
    const b = hoveredBucket();
    if (!b) return [];
    const solo = soloSeriesKey();
    return props.series()
      .map((s, idx) => ({
        key: s.key,
        label: s.label,
        color: seriesColor(idx, s.key),
        value: segmentValue(b, s.key),
      }))
      .filter(row => row.value > 0 && (!solo || solo === row.key))
      .slice(0, 6);
  });

  const tooltipAlign = computed<'left' | 'center' | 'right'>(() => {
    const idx = hoveredIdx();
    const len = visibleBuckets().length;
    if (idx === null || len <= 1) return 'center';
    const ratio = idx / Math.max(1, len - 1);
    if (ratio < 0.24) return 'left';
    if (ratio > 0.76) return 'right';
    return 'center';
  });

  return (
    <If
      when={visibleBuckets().length > 0 && maxBucketValue() > 0}
      else={
        <View
          style={{
            height: chartHeight,
            borderRadius: 16,
            backgroundColor: desktopGlassInsetFill(),
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Text style={{ fontSize: 12, color: p().mutedForeground }}>{props.emptyLabel}</Text>
        </View>
      }
    >
      <View style={{ gap: 10 }}>
        <View
          style={{ position: 'relative' }}
          onMouseLeave={() => hoveredIdx.set(null)}
        >
          {/* Floating Liquid Glass Hover Inspection Pill */}
          <If when={hoveredBucket() !== null}>
            <View
              style={{
                position: 'absolute',
                top: 4,
                left: tooltipAlign() === 'left' ? 4 : tooltipAlign() === 'center' ? 16 : undefined,
                right: tooltipAlign() === 'right' ? 4 : tooltipAlign() === 'center' ? 16 : undefined,
                zIndex: 20,
                alignItems:
                  tooltipAlign() === 'left'
                    ? 'flex-start'
                    : tooltipAlign() === 'right'
                      ? 'flex-end'
                      : 'center',
                pointerEvents: 'none',
              }}
            >
              <View
                style={{
                  ...desktopGlassPopoverStyle(12),
                  minWidth: 164,
                  maxWidth: 248,
                  paddingHorizontal: 11,
                  paddingVertical: 8,
                  gap: 5,
                }}
              >
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    paddingBottom: hoveredBreakdown().length > 1 ? 5 : 0,
                    borderBottomWidth: hoveredBreakdown().length > 1 ? 0.5 : 0,
                    borderBottomColor: desktopGlassDividerColor(),
                  }}
                >
                  <Text style={{ fontSize: 11.5, fontWeight: '600', color: p().foreground }}>
                    {hoveredBucket()?.label ?? ''}
                  </Text>
                  <Text
                    style={{
                      fontSize: 11.5,
                      fontWeight: '700',
                      color: p().foreground,
                      fontVariant: ['tabular-nums'],
                    }}
                  >
                    {hoveredBucket() ? props.formatValue(bucketTotal(hoveredBucket()!)) : ''}
                  </Text>
                </View>
                <If when={hoveredBreakdown().length > 1}>
                  <View style={{ gap: 3 }}>
                    <Each of={hoveredBreakdown()} key={row => row.key}>
                      {row => (
                        <View
                          style={{
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 10,
                          }}
                        >
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flex: 1, minWidth: 0 }}>
                            <View
                              style={{
                                width: 6,
                                height: 6,
                                borderRadius: 3,
                                backgroundColor: row().color,
                                flexShrink: 0,
                              }}
                            />
                            <Text
                              style={{
                                fontSize: 10.5,
                                color: p().mutedForeground,
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {row().label}
                            </Text>
                          </View>
                          <Text
                            style={{
                              fontSize: 10.5,
                              fontWeight: '600',
                              color: p().foreground,
                              fontVariant: ['tabular-nums'],
                            }}
                          >
                            {props.formatValue(row().value)}
                          </Text>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            </View>
          </If>

          {/* Subtle horizontal hairlines */}
          <View
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              height: chartHeight,
              justifyContent: 'space-between',
              pointerEvents: 'none',
            }}
          >
            <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor(), opacity: 0.7 }} />
            <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor(), opacity: 0.5 }} />
            <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor() }} />
          </View>

          {/* Stacked Bar Columns */}
          <View
            style={{
              height: chartHeight,
              flexDirection: 'row',
              alignItems: 'flex-end',
              gap: 3,
              paddingTop: 10,
            }}
          >
            <Each of={visibleBuckets()} key={b => b.ts}>
              {(bucket, idx) => {
                const isHovered = computed(() => hoveredIdx() === idx());
                const total = computed(() => bucketTotal(bucket()));
                const barPixelHeight = computed(() => {
                  const max = maxBucketValue();
                  const val = total();
                  if (max <= 0 || val <= 0) return 0;
                  const usable = chartHeight - 14;
                  return Math.max(4, Math.round((val / max) * usable));
                });
                const segments = computed(() => {
                  const b = bucket();
                  const solo = soloSeriesKey();
                  const sList = props.series();
                  if (sList.length === 0) {
                    const val = segmentValue(b, 'total');
                    return val > 0 ? [{ key: 'total', val, color: p().primary }] : [];
                  }
                  return sList
                    .map((s, sIdx) => ({
                      key: s.key,
                      val: segmentValue(b, s.key),
                      color: seriesColor(sIdx, s.key),
                    }))
                    .filter(seg => seg.val > 0 && (!solo || solo === seg.key));
                });

                return (
                  <View
                    style={{
                      flex: 1,
                      height: '100%',
                      justifyContent: 'flex-end',
                      paddingHorizontal: 1,
                      borderTopLeftRadius: 6,
                      borderTopRightRadius: 6,
                      backgroundColor: isHovered() ? desktopGlassHoverFill() : 'transparent',
                      transitionProperty: 'background-color',
                      transitionDuration: '120ms',
                    }}
                    onMouseEnter={() => hoveredIdx.set(idx())}
                  >
                    <If when={barPixelHeight() > 0}>
                      <View
                        style={{
                          width: '100%',
                          height: barPixelHeight(),
                          flexDirection: 'column-reverse',
                          overflow: 'hidden',
                          borderTopLeftRadius: 5,
                          borderTopRightRadius: 5,
                          transformOrigin: 'bottom center',
                          transform: [{ scaleY: props.reveal() }],
                          transitionProperty: 'transform',
                          transitionDuration: reduceMotion() ? '10ms' : '320ms',
                          transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
                        }}
                      >
                        <Each of={segments()} key={seg => seg.key}>
                          {seg => {
                            const segH = computed(() => {
                              const tVal = total();
                              const bH = barPixelHeight();
                              if (tVal <= 0 || bH <= 0) return 0;
                              return Math.max(2, Math.round((seg().val / tVal) * bH));
                            });
                            const dimmed = computed(
                              () => Boolean(activeFocusSeries() && activeFocusSeries() !== seg().key),
                            );
                            return (
                              <View
                                style={{
                                  width: '100%',
                                  height: segH(),
                                  backgroundColor: seg().color,
                                  opacity: dimmed() ? 0.22 : isHovered() ? 1 : 0.88,
                                  transitionProperty: 'opacity',
                                  transitionDuration: '140ms',
                                }}
                              />
                            );
                          }}
                        </Each>
                      </View>
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>

          {/* X-Axis Labels */}
          <View style={{ flexDirection: 'row', gap: 3, marginTop: 6 }}>
            <Each of={visibleBuckets()} key={b => b.ts}>
              {(bucket, idx) => {
                const show = computed(() => {
                  const i = idx();
                  const len = visibleBuckets().length;
                  return i === 0 || i === len - 1 || i % labelStep() === 0;
                });
                return (
                  <Text
                    style={{
                      flex: 1,
                      fontSize: 10,
                      color: hoveredIdx() === idx() ? p().foreground : p().mutedForeground,
                      textAlign: 'center',
                      fontVariant: ['tabular-nums'],
                      numberOfLines: 1,
                    }}
                  >
                    {show() ? bucket().label : ''}
                  </Text>
                );
              }}
            </Each>
          </View>
        </View>

        {/* Interactive Legend */}
        <If when={props.series().length > 1}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
            <Each of={props.series()} key={s => s.key}>
              {(s, idx) => {
                const isSolo = computed(() => soloSeriesKey() === s().key);
                const isDimmed = computed(
                  () => Boolean(activeFocusSeries() && activeFocusSeries() !== s().key),
                );
                return (
                  <Button
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 6,
                      paddingHorizontal: 9,
                      paddingVertical: 4,
                      borderRadius: 999,
                      borderWidth: 0,
                      backgroundColor: isSolo() ? desktopGlassActiveFill() : desktopGlassInsetFill(),
                      opacity: isDimmed() ? 0.42 : 1,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: desktopGlassActiveFill() }}
                    onMouseEnter={() => hoveredSeriesKey.set(s().key)}
                    onMouseLeave={() => hoveredSeriesKey.set(null)}
                    onPress={() => soloSeriesKey.set(isSolo() ? null : s().key)}
                  >
                    <View
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: 4,
                        backgroundColor: seriesColor(idx(), s().key),
                      }}
                    />
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: isSolo() ? '600' : '500',
                        color: isSolo() ? p().foreground : p().mutedForeground,
                        maxWidth: 132,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {s().label}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}

function LiquidTickMeter(props: {
  windowEntry: DesktopRankedWindow;
  mode: () => 'remaining' | 'usage';
  now: () => number;
  palette: () => UsagePalette;
  reveal: () => number;
}) {
  const p = () => desktopPalette();
  const win = () => props.windowEntry.window;

  const shownPercent = computed(() => {
    const rem = props.windowEntry.remainingPercent;
    const used = props.windowEntry.usedPercent;
    return props.mode() === 'remaining'
      ? rem ?? (used !== null ? 100 - used : null)
      : used ?? (rem !== null ? 100 - rem : null);
  });

  const barColor = computed(() =>
    resolveQuotaToneColor(props.windowEntry.remainingPercent, props.palette()),
  );

  const pace = computed(() => {
    props.now();
    const w = win();
    if (w.disablePace) return null;
    return quotaHelpers.calculatePace(
      props.windowEntry.usedPercent,
      w.resetAt ?? null,
      w.windowSeconds ?? null,
      props.windowEntry.key,
    );
  });

  const paceText = computed(() => {
    const v = pace();
    if (!v) return '';
    if (v.status === 'exhausted') return t('usageInsights.pace.exhausted');
    if (v.status === 'too-fast') return t('usageInsights.pace.fast');
    if (v.status === 'slightly-fast') return t('usageInsights.pace.elevated');
    return t('usageInsights.pace.onTrack');
  });

  const paceColor = computed(() => {
    const v = pace();
    const pal = props.palette();
    if (!v) return resolvePaletteTone(pal.safe, p().success);
    if (v.status === 'exhausted' || v.status === 'too-fast') {
      return resolvePaletteTone(pal.critical, p().error);
    }
    if (v.status === 'slightly-fast') {
      return resolvePaletteTone(pal.warning, p().warning);
    }
    return resolvePaletteTone(pal.safe, p().success);
  });

  const resetCountdown = computed(() => {
    const nowTs = props.now();
    const w = win();
    if (w.resetAt) {
      const secs = Math.max(0, Math.round((w.resetAt - nowTs) / 1000));
      return secs > 0
        ? t('usageInsights.limits.resetsIn', { time: quotaHelpers.formatRemainingTime(secs) })
        : t('usageInsights.limits.resettingSoon');
    }
    if (typeof w.resetAfterSeconds === 'number' && w.resetAfterSeconds > 0) {
      return t('usageInsights.limits.resetsIn', {
        time: quotaHelpers.formatRemainingTime(w.resetAfterSeconds),
      });
    }
    return w.resetAfterFormatted ?? '';
  });

  const resetClock = computed(() => {
    const w = win();
    if (!w.resetAt) return w.resetAtFormatted ?? '';
    return quotaHelpers.formatQuotaResetLabel(
      w.resetAt,
      w.resetAtFormatted,
      nativeTimeFormat() ?? 'auto',
    );
  });

  const label = () => quotaHelpers.formatWindowLabel(props.windowEntry.label);

  const tickMeterSvg = computed(() => {
    const pct = shownPercent();
    if (pct === null) return '';
    const fillFloat = (Math.max(0, Math.min(100, pct)) / 100) * TICK_COUNT * props.reveal();
    const fillColor = barColor();
    const emptyColor = p().dark ? 'rgba(255,255,255,0.085)' : 'rgba(15,23,42,0.08)';
    const w = 320;
    const h = 11;
    const gap = 2.6;
    const cellW = (w - gap * (TICK_COUNT - 1)) / TICK_COUNT;
    let rects = '';
    for (let i = 0; i < TICK_COUNT; i++) {
      const x = (i * (cellW + gap)).toFixed(2);
      const cw = cellW.toFixed(2);
      const rem = fillFloat - i;
      if (rem <= 0) {
        rects += `<rect x="${x}" y="0" width="${cw}" height="${h}" rx="2.6" fill="${emptyColor}"/>`;
      } else {
        const op = rem >= 1 ? 1 : Number((0.35 + rem * 0.65).toFixed(2));
        rects += `<rect x="${x}" y="0" width="${cw}" height="${h}" rx="2.6" fill="${fillColor}" fill-opacity="${op}"/>`;
        rects += `<rect x="${x}" y="0" width="${cw}" height="5" rx="2.2" fill="#ffffff" fill-opacity="${(op * 0.22).toFixed(2)}"/>`;
      }
    }
    return 'data:image/svg+xml,' + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">${rects}</svg>`,
    );
  });

  const elapsedPct = computed(() => {
    const v = pace();
    if (!v) return 0;
    return Math.max(0, Math.min(100, Math.round((v.elapsedRatio ?? 0) * 100)));
  });

  return (
    <View style={{ gap: 7 }}>
      {/* Header row: window label + pace pill | right-aligned value */}
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1, minWidth: 0 }}>
          <Text
            style={{
              fontSize: 12.5,
              fontWeight: '500',
              color: p().foreground,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          >
            {label()}
          </Text>
          <If when={!!paceText()}>
            <View
              style={{
                borderRadius: 999,
                paddingHorizontal: 7,
                paddingVertical: 1.5,
                backgroundColor: alphaHex(paceColor(), p().dark ? 0.16 : 0.12),
                flexShrink: 0,
              }}
            >
              <Text
                style={{
                  fontSize: 10,
                  fontWeight: '600',
                  color: paceColor(),
                  fontVariant: ['tabular-nums'],
                }}
              >
                {paceText()}
              </Text>
            </View>
          </If>
        </View>
        <Text
          style={{
            fontSize: 12.5,
            fontWeight: '600',
            color: p().foreground,
            fontVariant: ['tabular-nums'],
            flexShrink: 0,
          }}
        >
          {usageValueLabel(win(), props.mode())}
        </Text>
      </View>

      {/* Track 1: Single-SVG Apple-native segmented Liquid Glass tick meter */}
      <If when={shownPercent() !== null}>
        <View
          role="progressbar"
          accessibilityLabel={label()}
          accessibilityValue={{ min: 0, max: 100, now: shownPercent() ?? 0 }}
          style={{ width: '100%', height: 11 }}
        >
          <Image
            src={tickMeterSvg()}
            fadeDuration={0}
            style={{ width: '100%', height: 11, objectFit: 'fill' }}
          />
        </View>
      </If>

      {/* Track 2: Elapsed-time cycle hairline directly underneath */}
      <If when={!!pace()}>
        <View
          tooltip={t('usageInsights.limits.elapsedCycleHint')}
          style={{
            height: 3,
            borderRadius: 999,
            overflow: 'hidden',
            backgroundColor: p().dark
              ? 'rgba(255, 255, 255, 0.07)'
              : 'rgba(15, 23, 42, 0.065)',
          }}
        >
          <View
            style={{
              height: '100%',
              width: `${elapsedPct()}%`,
              borderRadius: 999,
              backgroundColor: alphaHex(p().mutedForeground, 0.65),
              transformOrigin: 'left center',
              transform: [{ scaleX: props.reveal() }],
              transitionProperty: 'transform',
              transitionDuration: reduceMotion() ? '10ms' : '360ms',
              transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
            }}
          />
        </View>
      </If>

      {/* Reset countdown + clock */}
      <If when={!!resetCountdown() || !!resetClock()}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flex: 1, minWidth: 0 }}>
            <Icon name="time" size={11.5} color={p().mutedForeground} opacity={0.78} />
            <Text
              style={{
                fontSize: 11,
                color: p().mutedForeground,
                fontVariant: ['tabular-nums'],
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {resetCountdown() || resetClock()}
            </Text>
          </View>
          <If when={!!resetCountdown() && !!resetClock() && resetCountdown() !== resetClock()}>
            <Text
              style={{
                fontSize: 11,
                color: p().mutedForeground,
                opacity: 0.78,
                fontVariant: ['tabular-nums'],
                flexShrink: 0,
              }}
            >
              {resetClock()}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}

function GlassActivityHeatmap(props: {
  cells: () => UsageAnalyticsHeatmapCell[];
  activeDays: () => number;
  currentStreakDays: () => number;
  longestStreakDays: () => number;
  backfilling: () => boolean;
  currency: () => UsageAnalyticsCurrency;
}) {
  const p = () => desktopPalette();
  const hovered = signal<UsageAnalyticsHeatmapCell | null>(null);
  const gridWidth = signal(800);

  const weeks = computed(() => {
    const all = props.cells();
    const cols: UsageAnalyticsHeatmapCell[][] = [];
    for (let i = 0; i < all.length; i += 7) {
      cols.push(all.slice(i, i + 7));
    }
    return cols;
  });

  const gridMetrics = computed(() => {
    const numCols = Math.max(1, weeks().length);
    const w = Math.max(240, gridWidth());
    const gap = 3;
    const cell = Math.max(6, Math.min(15, (w - gap * (numCols - 1)) / numCols));
    const totalW = numCols * cell + (numCols - 1) * gap;
    const totalH = 7 * cell + 6 * gap;
    return { numCols, gap, cell, totalW, totalH };
  });

  const heatmapSvg = computed(() => {
    const cols = weeks();
    const { gap, cell, totalW, totalH } = gridMetrics();
    const activeDate = hovered()?.date ?? null;
    const ringColor = alphaHex(p().foreground, 0.85);
    const cStr = cell.toFixed(2);
    const rx = Math.min(3, cell * 0.26).toFixed(2);
    let rects = '';
    for (let colIdx = 0; colIdx < cols.length; colIdx++) {
      const col = cols[colIdx];
      const x = (colIdx * (cell + gap)).toFixed(2);
      for (let rowIdx = 0; rowIdx < col.length; rowIdx++) {
        const item = col[rowIdx];
        const y = (rowIdx * (cell + gap)).toFixed(2);
        const fill = heatmapCellColor(item.level);
        if (activeDate === item.date) {
          rects += `<rect x="${x}" y="${y}" width="${cStr}" height="${cStr}" rx="${rx}" fill="${fill}" stroke="${ringColor}" stroke-width="1.2"/>`;
        } else {
          rects += `<rect x="${x}" y="${y}" width="${cStr}" height="${cStr}" rx="${rx}" fill="${fill}"/>`;
        }
      }
    }
    return 'data:image/svg+xml,' + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW.toFixed(1)}" height="${totalH.toFixed(1)}" viewBox="0 0 ${totalW.toFixed(1)} ${totalH.toFixed(1)}">${rects}</svg>`,
    );
  });

  function handlePointerMove(x: number, y: number) {
    const cols = weeks();
    if (cols.length === 0) return;
    const { gap, cell } = gridMetrics();
    const step = cell + gap;
    const colIdx = Math.floor(x / step);
    const rowIdx = Math.floor(y / step);
    if (colIdx < 0 || colIdx >= cols.length || rowIdx < 0 || rowIdx >= 7) {
      if (hovered() !== null) hovered.set(null);
      return;
    }
    const target = cols[colIdx]?.[rowIdx] ?? null;
    if (hovered()?.date !== target?.date) {
      hovered.set(target);
    }
  }

  const legendLevels: readonly (0 | 1 | 2 | 3 | 4)[] = [0, 1, 2, 3, 4];

  return (
    <View
      testID="desktop-usage-heatmap-card"
      style={{
        ...desktopGlassCardStyle(22),
        padding: 22,
        gap: 14,
      }}
    >
      <View
        style={{
          flexDirection: 'row',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
        }}
      >
        <View style={{ gap: 2 }}>
          <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground, letterSpacing: -0.2 }}>
            {t('usageInsights.heatmap.title')}
          </Text>
          <Text style={{ fontSize: 12, color: p().mutedForeground }}>
            {t('usageInsights.heatmap.hoverHint')}
          </Text>
        </View>

        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 14 }}>
          <If when={props.backfilling()}>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                borderRadius: 999,
                paddingHorizontal: 10,
                paddingVertical: 4,
                backgroundColor: alphaHex(p().primary, 0.14),
              }}
            >
              <DesktopSpinner name="refresh" size={11} color={p().primary} />
              <Text style={{ fontSize: 11, fontWeight: '500', color: p().primary }}>
                {t('usageInsights.status.backfilling')}
              </Text>
            </View>
          </If>

          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 5 }}>
            <Text style={{ fontSize: 12, color: p().mutedForeground }}>
              {t('usageInsights.heatmap.activeDays')}
            </Text>
            <Text style={{ fontSize: 12.5, fontWeight: '600', color: p().foreground, fontVariant: ['tabular-nums'] }}>
              {String(props.activeDays())}
            </Text>
          </View>

          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 5 }}>
            <Text style={{ fontSize: 12, color: p().mutedForeground }}>
              {t('usageInsights.heatmap.currentStreak')}
            </Text>
            <Text style={{ fontSize: 12.5, fontWeight: '600', color: p().foreground, fontVariant: ['tabular-nums'] }}>
              {`${props.currentStreakDays()}d`}
            </Text>
          </View>

          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 5 }}>
            <Text style={{ fontSize: 12, color: p().mutedForeground }}>
              {t('usageInsights.heatmap.longestStreak')}
            </Text>
            <Text style={{ fontSize: 12.5, fontWeight: '600', color: p().foreground, fontVariant: ['tabular-nums'] }}>
              {`${props.longestStreakDays()}d`}
            </Text>
          </View>
        </View>
      </View>

      {/* Single-SVG 53-week grid (424× fewer native views, retina-sharp, interactive pointer hover) */}
      <View
        style={{ width: '100%', height: Math.ceil(gridMetrics().totalH), justifyContent: 'center' }}
        onLayout={e => {
          const nextW = e.bounds?.size?.width;
          if (typeof nextW === 'number' && nextW > 100 && Math.abs(nextW - gridWidth()) > 4) {
            gridWidth.set(nextW);
          }
        }}
        onMouseMove={e => handlePointerMove(e.position.x, e.position.y)}
        onMouseLeave={() => hovered.set(null)}
      >
        <If when={weeks().length > 0}>
          <Image
            src={heatmapSvg()}
            fadeDuration={0}
            style={{
              width: gridMetrics().totalW,
              height: gridMetrics().totalH,
              objectFit: 'contain',
            }}
          />
        </If>
      </View>

      {/* Hover readout + intensity legend */}
      <View
        style={{
          flexDirection: 'row',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
        }}
      >
        <View style={{ minHeight: 16, justifyContent: 'center' }}>
          <If
            when={hovered() !== null}
            else={
              <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                {t('usageInsights.heatmap.hoverHint')}
              </Text>
            }
          >
            <Text
              style={{
                fontSize: 11.5,
                color: p().mutedForeground,
                fontVariant: ['tabular-nums'],
              }}
            >
              {`${hovered()?.date ?? ''} · ${formatInsightsCurrency(hovered()?.costUsd ?? 0, props.currency())} · ${formatInsightsCompact(hovered()?.totalTokens ?? 0)} ${t('usageInsights.units.tokens')} · ${hovered()?.sessions ?? 0} ${t('usageInsights.units.sessions')}`}
            </Text>
          </If>
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
          <Text style={{ fontSize: 11, color: p().mutedForeground }}>
            {t('usageInsights.heatmap.less')}
          </Text>
          <Each of={legendLevels} key={lvl => lvl}>
            {lvl => (
              <View
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: 2.5,
                  backgroundColor: heatmapCellColor(lvl()),
                }}
              />
            )}
          </Each>
          <Text style={{ fontSize: 11, color: p().mutedForeground }}>
            {t('usageInsights.heatmap.more')}
          </Text>
        </View>
      </View>
    </View>
  );
}

/**
 * Electron-aligned, Apple macOS 26 Liquid Glass Desktop Usage & Limits view
 * (`用量统计` + `套餐额度`). Shares the single-owner `createUsageInsightsController`.
 */
export function DesktopUsageView() {
  const p = () => desktopPalette();
  const lifetime = settingsPageLifetime(() => true);
  const initialOp = lifetime.operation();
  const initialDirectory = desktopCurrentDirectory(app.projects()) || undefined;

  const owner = createUsageInsightsController({
    send: initialOp?.request ?? (async () => {
      throw new Error('Runtime changed');
    }),
    current: initialOp?.current ?? (() => false),
    directory: initialDirectory,
    changed: next => state.set(next),
  });

  const state = signal<UsageInsightsState>(owner.state());

  // Restore last selected sub-tab across main-tab switches
  if (rememberedDesktopUsageTab() !== owner.state().segment) {
    owner.setSegment(rememberedDesktopUsageTab());
  }
  const spendChartMode = signal<'cost' | 'tokens'>('cost');
  const activityChartMode = signal<'turns' | 'sessions'>('turns');
  const expandedProviders = signal<Record<string, boolean>>({});
  const manualRefreshing = signal(false);
  const reveal = signal(reduceMotion() ? 1 : 0.08);

  let scroll!: ScrollRef;
  let revealTimer: ReturnType<typeof setTimeout> | undefined;

  function triggerReveal() {
    if (revealTimer !== undefined) clearTimeout(revealTimer);
    if (reduceMotion()) {
      reveal.set(1);
      return;
    }
    reveal.set(0.12);
    revealTimer = setTimeout(() => {
      reveal.set(1);
      revealTimer = undefined;
    }, 30);
  }

  lifetime.observeOperation(operation => owner.replaceLane(operation));

  effect(() => {
    const visible = lifetime.current();
    untracked(() => owner.setActive(visible));
    if (visible) triggerReveal();
  });

  async function handleRefresh() {
    if (manualRefreshing()) return;
    manualRefreshing.set(true);
    triggerReveal();
    try {
      await owner.refreshAll();
    } finally {
      manualRefreshing.set(false);
    }
  }

  function switchSegment(next: UsageInsightsSegment) {
    rememberedDesktopUsageTab.set(next);
    owner.setSegment(next);
    scroll?.scrollTo?.({ y: 0, animated: false });
    triggerReveal();
  }

  // Electron-aligned keyboard shortcuts (1/2/3/4 range, u/l tab, r refresh)
  cleanup(
    keymap.bind(
      {
        '1': () => {
          owner.setRange('24h');
          triggerReveal();
        },
        '2': () => {
          owner.setRange('7d');
          triggerReveal();
        },
        '3': () => {
          owner.setRange('30d');
          triggerReveal();
        },
        '4': () => {
          owner.setRange('90d');
          triggerReveal();
        },
        u: () => switchSegment('overview'),
        l: () => switchSegment('limits'),
        r: () => {
          void handleRefresh();
        },
      },
      { when: 'notEditing' },
    ),
  );

  cleanup(() => {
    if (revealTimer !== undefined) clearTimeout(revealTimer);
    owner.dispose();
  });

  const palette = computed(() => usageSemanticPalette(nativeAppearance.current(), colorScheme()));
  const rankedCards = computed(() => rankDesktopQuotaProviders(state().usage.results));
  const lowQuotaCount = computed(() => rankedCards().filter(card => card.hasLowQuota).length);
  const magpieCount = computed(() => rankedCards().filter(card => card.isMagpie).length);

  const visibleQuotaCards = computed<DesktopRankedProviderCard[]>(() => {
    const f = state().limitsFilter;
    if (f === 'low') return rankedCards().filter(c => c.hasLowQuota);
    if (f === 'magpie') return rankedCards().filter(c => c.isMagpie);
    return rankedCards();
  });

  // Responsive 2-column grids (matches Electron lg:grid-cols-2 / md:grid-cols-2)
  const contentWidth = computed(() => {
    const w = windowSize().width || 1280;
    const sidebar = desktopState.sidebarOpen() ? desktopState.sidebarWidth() : 0;
    return Math.max(480, w - sidebar);
  });
  const isTwoColOverview = computed(() => contentWidth() >= 840);
  const isTwoColLimits = computed(() => contentWidth() >= 720);
  const showUpdatedTimestamp = computed(() => contentWidth() >= 900);

  const quotaCardRows = computed(() => {
    const list = visibleQuotaCards();
    if (!isTwoColLimits()) return list.map(card => [card]);
    const rows: DesktopRankedProviderCard[][] = [];
    for (let i = 0; i < list.length; i += 2) {
      rows.push(list.slice(i, i + 2));
    }
    return rows;
  });

  const isRefreshing = computed(
    () =>
      manualRefreshing() ||
      state().analyticsRefreshing ||
      state().analyticsLoading ||
      state().usage.refreshing,
  );

  const lastUpdatedText = computed(() => {
    const ts =
      state().segment === 'limits'
        ? state().usage.results.reduce<number | null>(
            (latest, r) => (r.fetchedAt && (!latest || r.fetchedAt > latest) ? r.fetchedAt : latest),
            null,
          )
        : state().analytics?.meta.lastSyncedAt ?? state().analytics?.meta.generatedAt ?? null;
    if (!ts || !Number.isFinite(ts)) return '';
    return formatTimeForLocale(ts, nativeTimeFormat() ?? 'auto', intlLocale(), { fallback: '' });
  });

  const tabOptions = computed<readonly GlassSegmentOption<UsageInsightsSegment>[]>(() => [
    {
      value: 'overview',
      label: t('usageInsights.tabs.overview'),
      testID: 'desktop-usage-tab-overview',
    },
    {
      value: 'limits',
      label: t('usageInsights.tabs.limits'),
      badge: lowQuotaCount() > 0 ? lowQuotaCount() : null,
      testID: 'desktop-usage-tab-limits',
    },
  ]);

  const rangeOptions = computed<readonly GlassSegmentOption<UsageAnalyticsRange>[]>(() => [
    { value: '24h', label: t('usageInsights.range.24h'), testID: 'desktop-usage-range-24h' },
    { value: '7d', label: t('usageInsights.range.7d'), testID: 'desktop-usage-range-7d' },
    { value: '30d', label: t('usageInsights.range.30d'), testID: 'desktop-usage-range-30d' },
    { value: '90d', label: t('usageInsights.range.90d'), testID: 'desktop-usage-range-90d' },
  ]);

  const groupByOptions = computed<readonly GlassSegmentOption<UsageAnalyticsGroupBy>[]>(() => [
    { value: 'total', label: t('usageInsights.groupBy.total'), testID: 'desktop-usage-groupby-total' },
    { value: 'provider', label: t('usageInsights.groupBy.provider'), testID: 'desktop-usage-groupby-provider' },
    { value: 'model', label: t('usageInsights.groupBy.model'), testID: 'desktop-usage-groupby-model' },
    { value: 'project', label: t('usageInsights.groupBy.project'), testID: 'desktop-usage-groupby-project' },
  ]);

  const currencyOptions = computed<readonly GlassSegmentOption<UsageAnalyticsCurrency>[]>(() => [
    { value: 'USD', label: '$ USD', testID: 'desktop-usage-currency-usd' },
    { value: 'CNY', label: '¥ CNY', testID: 'desktop-usage-currency-cny' },
  ]);

  const spendModeOptions = computed<readonly GlassSegmentOption<'cost' | 'tokens'>[]>(() => [
    { value: 'cost', label: t('usageInsights.metrics.cost') },
    { value: 'tokens', label: t('usageInsights.metrics.tokens') },
  ]);

  const activityModeOptions = computed<readonly GlassSegmentOption<'turns' | 'sessions'>[]>(() => [
    { value: 'turns', label: t('usageInsights.metrics.turns') },
    { value: 'sessions', label: t('usageInsights.metrics.sessions') },
  ]);

  const limitsFilterOptions = computed<readonly GlassSegmentOption<UsageLimitsFilter>[]>(() => [
    {
      value: 'all',
      label: `${t('usageInsights.limits.filterAll')} ${rankedCards().length}`,
      testID: 'desktop-usage-limits-filter-all',
    },
    {
      value: 'low',
      label: `${t('usageInsights.limits.filterLow')} ${lowQuotaCount()}`,
      testID: 'desktop-usage-limits-filter-low',
    },
    ...(magpieCount() > 0
      ? [
          {
            value: 'magpie' as const,
            label: `Magpie ${magpieCount()}`,
            testID: 'desktop-usage-limits-filter-magpie',
          },
        ]
      : []),
  ]);

  const limitsModeOptions = computed<readonly GlassSegmentOption<'remaining' | 'usage'>[]>(() => [
    {
      value: 'remaining',
      label: t('usageInsights.limits.modeRemaining'),
      testID: 'desktop-usage-limits-mode-remaining',
    },
    {
      value: 'usage',
      label: t('usageInsights.limits.modeUsed'),
      testID: 'desktop-usage-limits-mode-usage',
    },
  ]);

  const providerFilterItems = computed(() => [
    { value: '', label: t('usageInsights.filters.allProviders') },
    ...(state().analytics?.availableFilters.providers ?? []).map(item => ({
      value: item.id,
      label: item.label,
    })),
  ]);

  const projectFilterItems = computed(() => [
    { value: '', label: t('usageInsights.filters.allProjects') },
    ...(state().analytics?.availableFilters.projects ?? []).map(item => ({
      value: item.dir,
      label: item.label,
    })),
  ]);

  const activeProviderLabel = computed(() => {
    const cur = state().provider;
    if (!cur) return t('usageInsights.filters.allProviders');
    return (
      state().analytics?.availableFilters.providers.find(item => item.id === cur)?.label ?? cur
    );
  });

  const activeProjectLabel = computed(() => {
    const cur = state().project;
    if (!cur) return t('usageInsights.filters.allProjects');
    return (
      state().analytics?.availableFilters.projects.find(item => item.dir === cur)?.label ?? cur
    );
  });

  const hasActiveFilters = computed(() =>
    Boolean(state().provider || state().model || state().project),
  );

  const tokenBreakdown = computed(() => {
    const summary = state().analytics?.summary;
    if (!summary || summary.totalTokens <= 0) return [];
    const total = summary.totalTokens;
    return [
      {
        key: 'input',
        label: t('usageInsights.tokens.input'),
        value: summary.inputTokens,
        pct: (summary.inputTokens / total) * 100,
        color: p().primary,
      },
      {
        key: 'output',
        label: t('usageInsights.tokens.output'),
        value: summary.outputTokens,
        pct: (summary.outputTokens / total) * 100,
        color: p().info,
      },
      {
        key: 'reasoning',
        label: t('usageInsights.tokens.reasoning'),
        value: summary.reasoningTokens,
        pct: (summary.reasoningTokens / total) * 100,
        color: p().warning,
      },
      {
        key: 'cacheRead',
        label: t('usageInsights.tokens.cacheRead'),
        value: summary.cacheReadTokens,
        pct: (summary.cacheReadTokens / total) * 100,
        color: p().success,
      },
    ].filter(seg => seg.value > 0);
  });

  const toggleExpanded = (providerId: string) => {
    desktopConfigureDisclosureLayout(200);
    expandedProviders.set({
      ...expandedProviders(),
      [providerId]: !expandedProviders()[providerId],
    });
  };

  const formatCost = (v: number) => formatInsightsCurrency(v, state().currency);
  const formatTokens = (v: number) => formatInsightsCompact(v);
  const formatInt = (v: number) => Math.round(v).toLocaleString();

  const ambientAuraImage = computed(() => {
    const pal = p();
    const c1 = alphaHex(pal.primary, pal.dark ? 0.16 : 0.11);
    const c2 = alphaHex(pal.info, pal.dark ? 0.13 : 0.09);
    const c3 = alphaHex(pal.success, pal.dark ? 0.07 : 0.05);
    return `radial-gradient(circle at 18% 0%, ${c1} 0%, transparent 62%), radial-gradient(circle at 82% 0%, ${c2} 0%, transparent 64%), radial-gradient(circle at 52% 0%, ${c3} 0%, transparent 58%)`;
  });

  return (
    <View
      testID="desktop-usage-view"
      style={{
        flex: 1,
        position: 'relative',
        flexDirection: 'column',
        backgroundColor: p().background,
        overflow: 'hidden',
      }}
    >
      {/* Translucent Atmospheric Aura behind Liquid Glass Cards (seamless vertical fade) */}
      <View
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          height: 460,
          backgroundImage: ambientAuraImage(),
          maskImage: 'linear-gradient(180deg, rgba(0, 0, 0, 1) 0%, rgba(0, 0, 0, 0.5) 45%, rgba(0, 0, 0, 0) 100%)',
          pointerEvents: 'none',
        }}
      />

      {/* Sticky 48px Glass Titlebar (Title left | Segmented Switch center | Actions right) */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: DESKTOP_GEOMETRY.headerHeight,
          paddingLeft: desktopState.sidebarOpen() ? 20 : desktopLeftControlsClearance(),
          paddingRight: 16,
          borderBottomWidth: 0.5,
          borderBottomColor: desktopGlassDividerColor(),
          backgroundColor: p().dark ? 'rgba(26, 26, 26, 0.72)' : 'rgba(255, 255, 255, 0.74)',
          backdropFilter: platform.os !== 'android' ? 'blur(22px) saturate(1.4)' : undefined,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          zIndex: 15,
        }}
      >
        {/* Left: Icon + Title */}
        <View
          desktop={{ windowDrag: false }}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 120, flex: 1 }}
        >
          <View
            style={{
              width: 28,
              height: 28,
              borderRadius: 9,
              backgroundColor: alphaHex(p().primary, p().dark ? 0.16 : 0.10),
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Icon name="bar-chart-2" size={15} color={p().primary} />
          </View>
          <Text
            style={{
              fontSize: 14,
              fontWeight: '600',
              letterSpacing: -0.2,
              color: p().foreground,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          >
            {t('usageInsights.title')}
          </Text>
        </View>

        {/* Center: Floating Liquid Glass Tab Switcher */}
        <View desktop={{ windowDrag: false }} style={{ alignItems: 'center', justifyContent: 'center' }}>
          <GlassSegmentedControl<UsageInsightsSegment>
            options={tabOptions}
            value={() => state().segment}
            onChange={switchSegment}
            ariaLabel={t('usageInsights.tabs.ariaLabel')}
          />
        </View>

        {/* Right: Updated time + Refresh + Usage Settings + Window Controls */}
        <View
          desktop={{ windowDrag: false }}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 6,
            minWidth: 120,
            flex: 1,
          }}
        >
          <If when={showUpdatedTimestamp() && !!lastUpdatedText()}>
            <Text
              style={{
                fontSize: 11,
                color: p().mutedForeground,
                fontVariant: ['tabular-nums'],
                marginRight: 4,
              }}
            >
              {t('usageInsights.status.updatedAt', { time: lastUpdatedText() })}
            </Text>
          </If>

          <Button
            testID="desktop-usage-refresh"
            tooltip={t('usageInsights.actions.refresh')}
            accessibilityLabel={t('usageInsights.actions.refresh')}
            style={{
              width: 30,
              height: 30,
              borderRadius: 9,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => {
              void handleRefresh();
            }}
          >
            <If
              when={isRefreshing()}
              else={<Icon name="refresh" size={15} color={p().mutedForeground} />}
            >
              <DesktopSpinner name="refresh" size={15} color={p().primary} />
            </If>
          </Button>

          <Button
            testID="desktop-usage-settings"
            tooltip={t('usageInsights.actions.settings')}
            accessibilityLabel={t('usageInsights.actions.settings')}
            style={{
              width: 30,
              height: 30,
              borderRadius: 9,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => desktopOpenSettings({ page: 'usage' })}
          >
            <Icon name="settings-3" size={15.5} color={p().mutedForeground} />
          </Button>

          <DesktopWindowsWindowControls visible />
        </View>
      </View>

      {/* Main Scroll Canvas (centered maxWidth 1160px) */}
      <Scroll
        testID="desktop-usage-scroll"
        ref={scroll}
        style={{ flex: 1 }}
        contentStyle={{
          paddingHorizontal: 28,
          paddingTop: 20,
          paddingBottom: 40,
          alignItems: 'center',
        }}
      >
        <View style={{ width: '100%', maxWidth: 1160, gap: 16 }}>
          {/* ============================================================== */}
          {/* TAB 1: USAGE OVERVIEW (用量统计)                               */}
          {/* ============================================================== */}
          <If when={state().segment === 'overview'}>
            <View testID="desktop-usage-overview-panel" style={{ gap: 16 }}>
              {/* Floating Liquid Glass Filter Strip */}
              <View
                style={{
                  ...desktopGlassCardStyle(18),
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  flexDirection: 'row',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  <GlassSegmentedControl<UsageAnalyticsRange>
                    options={rangeOptions}
                    value={() => state().range}
                    onChange={r => {
                      owner.setRange(r);
                      triggerReveal();
                    }}
                    size="sm"
                    ariaLabel={t('usageInsights.filters.range')}
                  />

                  <GlassFilterPopover
                    testID="desktop-usage-filter-provider"
                    label={t('usageInsights.filters.provider')}
                    activeLabel={activeProviderLabel}
                    hasSelection={() => Boolean(state().provider)}
                    items={providerFilterItems}
                    selectedValue={() => state().provider ?? ''}
                    onSelect={v => {
                      owner.setProvider(v || null);
                      triggerReveal();
                    }}
                  />

                  <GlassFilterPopover
                    testID="desktop-usage-filter-project"
                    label={t('usageInsights.filters.project')}
                    activeLabel={activeProjectLabel}
                    hasSelection={() => Boolean(state().project)}
                    items={projectFilterItems}
                    selectedValue={() => state().project ?? ''}
                    onSelect={v => {
                      owner.setProject(v || null);
                      triggerReveal();
                    }}
                  />

                  <If when={Boolean(state().model)}>
                    <Button
                      testID="desktop-usage-clear-model"
                      style={{
                        height: 30,
                        paddingHorizontal: 10,
                        borderRadius: 999,
                        backgroundColor: alphaHex(p().primary, p().dark ? 0.20 : 0.12),
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 5,
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: alphaHex(p().primary, p().dark ? 0.28 : 0.18) }}
                      onPress={() => {
                        owner.setModel(null);
                        triggerReveal();
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 11.5,
                          fontWeight: '600',
                          color: p().primary,
                          maxWidth: 148,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {state().model ?? ''}
                      </Text>
                      <Icon name="close" size={11.5} color={p().primary} />
                    </Button>
                  </If>

                  <If when={hasActiveFilters()}>
                    <Button
                      testID="desktop-usage-reset-filters"
                      style={{
                        height: 30,
                        paddingHorizontal: 9,
                        borderRadius: 999,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 4,
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={() => {
                        owner.resetFilters();
                        triggerReveal();
                      }}
                    >
                      <Icon name="close" size={12} color={p().mutedForeground} />
                      <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().mutedForeground }}>
                        {t('usageInsights.filters.reset')}
                      </Text>
                    </Button>
                  </If>
                </View>

                <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  <GlassSegmentedControl<UsageAnalyticsGroupBy>
                    options={groupByOptions}
                    value={() => state().groupBy}
                    onChange={g => {
                      owner.setGroupBy(g);
                      triggerReveal();
                    }}
                    size="sm"
                    ariaLabel={t('usageInsights.filters.groupBy')}
                  />

                  <GlassSegmentedControl<UsageAnalyticsCurrency>
                    options={currencyOptions}
                    value={() => state().currency}
                    onChange={c => owner.setCurrency(c)}
                    size="sm"
                    ariaLabel={t('usageInsights.filters.currency')}
                  />
                </View>
              </View>

              {/* Analytics Error Banner (preserves prior snapshot) */}
              <If when={state().analyticsError}>
                <View
                  role="alert"
                  style={{
                    borderRadius: 16,
                    paddingHorizontal: 16,
                    paddingVertical: 11,
                    backgroundColor: alphaHex(p().error, p().dark ? 0.14 : 0.09),
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
                    <Icon name="alert" size={15} color={p().error} />
                    <Text style={{ fontSize: 12.5, color: p().error, flex: 1 }}>
                      {t('usageInsights.error.analyticsFailed')}
                    </Text>
                  </View>
                  <Button
                    style={{
                      height: 28,
                      paddingHorizontal: 11,
                      borderRadius: 999,
                      backgroundColor: desktopGlassInsetFill(),
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: desktopGlassActiveFill() }}
                    onPress={() => {
                      void owner.fetchAnalytics(true);
                    }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '600', color: p().foreground }}>
                      {t('usageInsights.actions.retry')}
                    </Text>
                  </Button>
                </View>
              </If>

              {/* Initial Loading Glass Skeleton */}
              <If when={state().analyticsLoading && !state().analytics}>
                <View style={{ flexDirection: isTwoColOverview() ? 'row' : 'column', gap: 16 }}>
                  <View
                    style={{
                      ...desktopGlassCardStyle(22),
                      flex: 1,
                      height: 310,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <DesktopSpinner name="loader-4" size={20} color={p().mutedForeground} />
                  </View>
                  <View
                    style={{
                      ...desktopGlassCardStyle(22),
                      flex: 1,
                      height: 310,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <DesktopSpinner name="loader-4" size={20} color={p().mutedForeground} />
                  </View>
                </View>
              </If>

              {/* No Local OpenCode DB Empty State */}
              <If when={state().analytics?.meta.emptyReason === 'no_opencode_db'}>
                <View
                  style={{
                    ...desktopGlassCardStyle(24),
                    paddingHorizontal: 28,
                    paddingVertical: 56,
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 10,
                  }}
                >
                  <View
                    style={{
                      width: 48,
                      height: 48,
                      borderRadius: 16,
                      backgroundColor: desktopGlassInsetFill(),
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Icon name="database-2" size={22} color={p().mutedForeground} />
                  </View>
                  <Text style={{ fontSize: 15, fontWeight: '600', color: p().foreground, marginTop: 2 }}>
                    {t('usageInsights.empty.noDbTitle')}
                  </Text>
                  <Text
                    style={{
                      fontSize: 12.5,
                      color: p().mutedForeground,
                      textAlign: 'center',
                      maxWidth: 420,
                      lineHeight: 19,
                    }}
                  >
                    {t('usageInsights.empty.noDbDescription')}
                  </Text>
                </View>
              </If>

              {/* Main Analytics Content */}
              <If
                when={
                  Boolean(state().analytics) &&
                  state().analytics!.meta.emptyReason !== 'no_opencode_db'
                }
              >
                <View style={{ gap: 16 }}>
                  {/* 2-Column Hero Measure Cards */}
                  <View style={{ flexDirection: isTwoColOverview() ? 'row' : 'column', gap: 16 }}>
                    {/* Hero 1: Spend & Tokens */}
                    <View
                      testID="desktop-usage-hero-spend-card"
                      style={{
                        ...desktopGlassCardStyle(22),
                        flex: 1,
                        minWidth: 0,
                        padding: 22,
                        gap: 16,
                        opacity: state().analyticsRefreshing ? 0.88 : 1,
                      }}
                    >
                      <View
                        style={{
                          flexDirection: 'row',
                          alignItems: 'flex-start',
                          justifyContent: 'space-between',
                          gap: 12,
                        }}
                      >
                        <View style={{ gap: 6, flex: 1, minWidth: 0 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                            <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().mutedForeground }}>
                              {t('usageInsights.cards.spendAndTokens')}
                            </Text>
                            <DeltaPill
                              delta={() =>
                                spendChartMode() === 'cost'
                                  ? state().analytics?.previousPeriod?.costDeltaPct
                                  : state().analytics?.previousPeriod?.tokensDeltaPct
                              }
                            />
                          </View>
                          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
                            <Text
                              testID="desktop-usage-hero-spend"
                              style={{
                                fontSize: 30,
                                fontWeight: '600',
                                letterSpacing: -0.8,
                                lineHeight: 34,
                                color: p().foreground,
                                fontVariant: ['tabular-nums'],
                              }}
                            >
                              {spendChartMode() === 'cost'
                                ? formatInsightsCurrency(state().analytics!.summary.costUsd, state().currency)
                                : formatInsightsCompact(state().analytics!.summary.totalTokens)}
                            </Text>
                            <Text
                              style={{
                                fontSize: 12.5,
                                fontWeight: '500',
                                color: p().mutedForeground,
                                fontVariant: ['tabular-nums'],
                              }}
                            >
                              {spendChartMode() === 'cost'
                                ? `${formatInsightsCompact(state().analytics!.summary.totalTokens)} ${t('usageInsights.units.tokens')}`
                                : formatInsightsCurrency(state().analytics!.summary.costUsd, state().currency)}
                            </Text>
                          </View>
                        </View>

                        <GlassSegmentedControl<'cost' | 'tokens'>
                          options={spendModeOptions}
                          value={spendChartMode}
                          onChange={m => {
                            spendChartMode.set(m);
                            triggerReveal();
                          }}
                          size="sm"
                        />
                      </View>

                      <GlassStackedBarChart
                        buckets={() => state().analytics?.buckets ?? []}
                        series={() => state().analytics?.series ?? []}
                        metric={spendChartMode}
                        formatValue={v => (spendChartMode() === 'cost' ? formatCost(v) : formatTokens(v))}
                        emptyLabel={t('usageInsights.empty.noRangeData')}
                        reveal={reveal}
                      />

                      {/* Compact Token Composition Bar */}
                      <If when={tokenBreakdown().length > 0}>
                        <View
                          style={{
                            borderTopWidth: 0.5,
                            borderTopColor: desktopGlassDividerColor(),
                            paddingTop: 12,
                            gap: 9,
                          }}
                        >
                          <View
                            style={{
                              height: 6,
                              borderRadius: 999,
                              overflow: 'hidden',
                              backgroundColor: desktopGlassInsetFill(),
                              flexDirection: 'row',
                              gap: 1.5,
                            }}
                          >
                            <Each of={tokenBreakdown()} key={seg => seg.key}>
                              {seg => (
                                <View
                                  style={{
                                    flexGrow: Math.max(1, Math.round(seg().pct * 10)),
                                    height: '100%',
                                    borderRadius: 999,
                                    backgroundColor: seg().color,
                                  }}
                                />
                              )}
                            </Each>
                          </View>
                          <View
                            style={{
                              flexDirection: 'row',
                              flexWrap: 'wrap',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                            }}
                          >
                            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
                              <Each of={tokenBreakdown()} key={seg => seg.key}>
                                {seg => (
                                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                    <View
                                      style={{
                                        width: 6,
                                        height: 6,
                                        borderRadius: 3,
                                        backgroundColor: seg().color,
                                      }}
                                    />
                                    <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                                      {seg().label}
                                    </Text>
                                    <Text
                                      style={{
                                        fontSize: 11,
                                        fontWeight: '600',
                                        color: p().foreground,
                                        fontVariant: ['tabular-nums'],
                                      }}
                                    >
                                      {formatInsightsCompact(seg().value)}
                                    </Text>
                                  </View>
                                )}
                              </Each>
                            </View>
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                                {t('usageInsights.tokens.cacheHit')}
                              </Text>
                              <Text
                                style={{
                                  fontSize: 11.5,
                                  fontWeight: '600',
                                  color: p().success,
                                  fontVariant: ['tabular-nums'],
                                }}
                              >
                                {`${Math.round(state().analytics!.summary.cacheHitRate * 100)}%`}
                              </Text>
                            </View>
                          </View>
                        </View>
                      </If>
                    </View>

                    {/* Hero 2: Sessions & Turns */}
                    <View
                      testID="desktop-usage-hero-activity-card"
                      style={{
                        ...desktopGlassCardStyle(22),
                        flex: 1,
                        minWidth: 0,
                        padding: 22,
                        gap: 16,
                        opacity: state().analyticsRefreshing ? 0.88 : 1,
                      }}
                    >
                      <View
                        style={{
                          flexDirection: 'row',
                          alignItems: 'flex-start',
                          justifyContent: 'space-between',
                          gap: 12,
                        }}
                      >
                        <View style={{ gap: 6, flex: 1, minWidth: 0 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                            <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().mutedForeground }}>
                              {t('usageInsights.cards.sessionsAndTurns')}
                            </Text>
                            <DeltaPill
                              delta={() =>
                                activityChartMode() === 'turns'
                                  ? state().analytics?.previousPeriod?.turnsDeltaPct
                                  : state().analytics?.previousPeriod?.sessionsDeltaPct
                              }
                            />
                          </View>
                          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
                            <Text
                              testID="desktop-usage-hero-activity"
                              style={{
                                fontSize: 30,
                                fontWeight: '600',
                                letterSpacing: -0.8,
                                lineHeight: 34,
                                color: p().foreground,
                                fontVariant: ['tabular-nums'],
                              }}
                            >
                              {activityChartMode() === 'turns'
                                ? state().analytics!.summary.turns.toLocaleString()
                                : state().analytics!.summary.sessions.toLocaleString()}
                            </Text>
                            <Text
                              style={{
                                fontSize: 12.5,
                                fontWeight: '500',
                                color: p().mutedForeground,
                                fontVariant: ['tabular-nums'],
                              }}
                            >
                              {activityChartMode() === 'turns'
                                ? `${state().analytics!.summary.sessions.toLocaleString()} ${t('usageInsights.units.sessions')}`
                                : `${state().analytics!.summary.turns.toLocaleString()} ${t('usageInsights.units.turns')}`}
                            </Text>
                          </View>
                        </View>

                        <GlassSegmentedControl<'turns' | 'sessions'>
                          options={activityModeOptions}
                          value={activityChartMode}
                          onChange={m => {
                            activityChartMode.set(m);
                            triggerReveal();
                          }}
                          size="sm"
                        />
                      </View>

                      <GlassStackedBarChart
                        buckets={() => state().analytics?.buckets ?? []}
                        series={() => state().analytics?.series ?? []}
                        metric={activityChartMode}
                        formatValue={formatInt}
                        emptyLabel={t('usageInsights.empty.noRangeData')}
                        reveal={reveal}
                      />

                      {/* 3-Column Efficiency Strip */}
                      <View
                        style={{
                          borderTopWidth: 0.5,
                          borderTopColor: desktopGlassDividerColor(),
                          paddingTop: 12,
                          flexDirection: 'row',
                          gap: 12,
                        }}
                      >
                        <View style={{ flex: 1, gap: 3 }}>
                          <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                            {t('usageInsights.metrics.avgTokensPerTurn')}
                          </Text>
                          <Text
                            style={{
                              fontSize: 14,
                              fontWeight: '600',
                              color: p().foreground,
                              fontVariant: ['tabular-nums'],
                            }}
                          >
                            {formatInsightsCompact(state().analytics!.summary.avgTokensPerTurn)}
                          </Text>
                        </View>
                        <View style={{ flex: 1, gap: 3 }}>
                          <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                            {t('usageInsights.metrics.avgCostPerSession')}
                          </Text>
                          <Text
                            style={{
                              fontSize: 14,
                              fontWeight: '600',
                              color: p().foreground,
                              fontVariant: ['tabular-nums'],
                            }}
                          >
                            {formatInsightsCurrency(state().analytics!.summary.avgCostPerSession, state().currency)}
                          </Text>
                        </View>
                        <View style={{ flex: 1, gap: 3 }}>
                          <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                            {t('usageInsights.metrics.activeProviders')}
                          </Text>
                          <Text
                            style={{
                              fontSize: 14,
                              fontWeight: '600',
                              color: p().foreground,
                              fontVariant: ['tabular-nums'],
                            }}
                          >
                            {String(state().analytics!.providers.length)}
                          </Text>
                        </View>
                      </View>
                    </View>
                  </View>

                  {/* 2-Column Drilldown Leaderboards: Models & Projects */}
                  <View style={{ flexDirection: isTwoColOverview() ? 'row' : 'column', gap: 16 }}>
                    {/* Top Models Card */}
                    <View
                      testID="desktop-usage-models-card"
                      style={{
                        ...desktopGlassCardStyle(22),
                        flex: 1,
                        minWidth: 0,
                        padding: 22,
                        gap: 12,
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <View style={{ gap: 2 }}>
                          <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground, letterSpacing: -0.2 }}>
                            {t('usageInsights.leaderboards.models')}
                          </Text>
                          <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                            {t('usageInsights.leaderboards.clickToFilter')}
                          </Text>
                        </View>
                        <View
                          style={{
                            borderRadius: 999,
                            paddingHorizontal: 9,
                            paddingVertical: 3,
                            backgroundColor: desktopGlassInsetFill(),
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 11,
                              fontWeight: '600',
                              color: p().mutedForeground,
                              fontVariant: ['tabular-nums'],
                            }}
                          >
                            {String(state().analytics!.models.length)}
                          </Text>
                        </View>
                      </View>

                      <If
                        when={state().analytics!.models.length > 0}
                        else={
                          <View style={{ paddingVertical: 32, alignItems: 'center' }}>
                            <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                              {t('usageInsights.empty.noRangeData')}
                            </Text>
                          </View>
                        }
                      >
                        <View style={{ gap: 6 }}>
                          <Each
                            of={state().analytics!.models.slice(0, 8)}
                            key={row => `${row.providerId}:${row.id}`}
                          >
                            {row => {
                              const selected = computed(() => state().model === row().id);
                              const shareWidth = computed<`${number}%`>(
                                () => `${Math.max(2, Math.round(row().share * 100))}%`,
                              );
                              return (
                                <Button
                                  style={{
                                    width: '100%',
                                    borderRadius: 13,
                                    paddingHorizontal: 12,
                                    paddingVertical: 9,
                                    gap: 6,
                                    backgroundColor: selected()
                                      ? alphaHex(p().primary, p().dark ? 0.18 : 0.11)
                                      : desktopGlassInsetFill(),
                                    ...DESKTOP_BTN_TRANSITION,
                                  }}
                                  hoverStyle={{
                                    backgroundColor: selected()
                                      ? alphaHex(p().primary, p().dark ? 0.24 : 0.15)
                                      : desktopGlassHoverFill(),
                                  }}
                                  onPress={() => {
                                    owner.setModel(selected() ? null : row().id);
                                    triggerReveal();
                                  }}
                                >
                                  <View
                                    style={{
                                      flexDirection: 'row',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      gap: 8,
                                    }}
                                  >
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1, minWidth: 0 }}>
                                      <Text
                                        style={{
                                          fontSize: 12.5,
                                          fontWeight: '600',
                                          color: p().foreground,
                                          flexShrink: 1,
                                          numberOfLines: 1,
                                          textOverflow: 'ellipsis',
                                        }}
                                      >
                                        {row().label}
                                      </Text>
                                      <View
                                        style={{
                                          borderRadius: 6,
                                          paddingHorizontal: 6,
                                          paddingVertical: 1.5,
                                          backgroundColor: desktopGlassInsetFill(),
                                          flexShrink: 0,
                                        }}
                                      >
                                        <Text style={{ fontSize: 10, fontWeight: '500', color: p().mutedForeground }}>
                                          {row().providerLabel}
                                        </Text>
                                      </View>
                                    </View>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                                      <Text
                                        style={{
                                          fontSize: 12.5,
                                          fontWeight: '600',
                                          color: p().foreground,
                                          fontVariant: ['tabular-nums'],
                                        }}
                                      >
                                        {formatInsightsCurrency(row().costUsd, state().currency)}
                                      </Text>
                                      <Text
                                        style={{
                                          width: 34,
                                          textAlign: 'right',
                                          fontSize: 11,
                                          color: p().mutedForeground,
                                          fontVariant: ['tabular-nums'],
                                        }}
                                      >
                                        {formatInsightsShare(row().share)}
                                      </Text>
                                    </View>
                                  </View>

                                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                    <Text
                                      style={{
                                        fontSize: 11,
                                        color: p().mutedForeground,
                                        fontVariant: ['tabular-nums'],
                                      }}
                                    >
                                      {`${formatInsightsCompact(row().totalTokens)} ${t('usageInsights.units.tokens')} · ${row().turns} ${t('usageInsights.units.turns')}`}
                                    </Text>
                                    <Text
                                      style={{
                                        fontSize: 11,
                                        color: p().mutedForeground,
                                        fontVariant: ['tabular-nums'],
                                      }}
                                    >
                                      {`${row().sessions} ${t('usageInsights.units.sessions')}`}
                                    </Text>
                                  </View>

                                  <View
                                    style={{
                                      height: 3.5,
                                      borderRadius: 999,
                                      overflow: 'hidden',
                                      backgroundColor: p().dark
                                        ? 'rgba(255, 255, 255, 0.06)'
                                        : 'rgba(15, 23, 42, 0.06)',
                                    }}
                                  >
                                    <View
                                      style={{
                                        height: '100%',
                                        width: shareWidth(),
                                        borderRadius: 999,
                                        backgroundColor: alphaHex(p().primary, 0.85),
                                      }}
                                    />
                                  </View>
                                </Button>
                              );
                            }}
                          </Each>
                        </View>
                      </If>
                    </View>

                    {/* Top Projects Card */}
                    <View
                      testID="desktop-usage-projects-card"
                      style={{
                        ...desktopGlassCardStyle(22),
                        flex: 1,
                        minWidth: 0,
                        padding: 22,
                        gap: 12,
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <View style={{ gap: 2 }}>
                          <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground, letterSpacing: -0.2 }}>
                            {t('usageInsights.leaderboards.projects')}
                          </Text>
                          <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                            {t('usageInsights.leaderboards.clickToFilter')}
                          </Text>
                        </View>
                        <View
                          style={{
                            borderRadius: 999,
                            paddingHorizontal: 9,
                            paddingVertical: 3,
                            backgroundColor: desktopGlassInsetFill(),
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 11,
                              fontWeight: '600',
                              color: p().mutedForeground,
                              fontVariant: ['tabular-nums'],
                            }}
                          >
                            {String(state().analytics!.projects.length)}
                          </Text>
                        </View>
                      </View>

                      <If
                        when={state().analytics!.projects.length > 0}
                        else={
                          <View style={{ paddingVertical: 32, alignItems: 'center' }}>
                            <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                              {t('usageInsights.empty.noRangeData')}
                            </Text>
                          </View>
                        }
                      >
                        <View style={{ gap: 6 }}>
                          <Each
                            of={state().analytics!.projects.slice(0, 8)}
                            key={row => row.dir || '__unknown__'}
                          >
                            {row => {
                              const selected = computed(() => Boolean(row().dir) && state().project === row().dir);
                              const shareWidth = computed<`${number}%`>(
                                () => `${Math.max(2, Math.round(row().share * 100))}%`,
                              );
                              return (
                                <Button
                                  disabled={!row().dir}
                                  style={{
                                    width: '100%',
                                    borderRadius: 13,
                                    paddingHorizontal: 12,
                                    paddingVertical: 9,
                                    gap: 6,
                                    backgroundColor: selected()
                                      ? alphaHex(p().info, p().dark ? 0.18 : 0.11)
                                      : desktopGlassInsetFill(),
                                    ...DESKTOP_BTN_TRANSITION,
                                  }}
                                  hoverStyle={
                                    row().dir
                                      ? {
                                          backgroundColor: selected()
                                            ? alphaHex(p().info, p().dark ? 0.24 : 0.15)
                                            : desktopGlassHoverFill(),
                                        }
                                      : undefined
                                  }
                                  onPress={() => {
                                    if (!row().dir) return;
                                    owner.setProject(selected() ? null : row().dir);
                                    triggerReveal();
                                  }}
                                >
                                  <View
                                    style={{
                                      flexDirection: 'row',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      gap: 8,
                                    }}
                                  >
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1, minWidth: 0 }}>
                                      <Icon name="folder-open" size={13.5} color={p().mutedForeground} />
                                      <Text
                                        style={{
                                          fontSize: 12.5,
                                          fontWeight: '600',
                                          color: p().foreground,
                                          flexShrink: 1,
                                          numberOfLines: 1,
                                          textOverflow: 'ellipsis',
                                        }}
                                      >
                                        {row().label}
                                      </Text>
                                    </View>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                                      <Text
                                        style={{
                                          fontSize: 12.5,
                                          fontWeight: '600',
                                          color: p().foreground,
                                          fontVariant: ['tabular-nums'],
                                        }}
                                      >
                                        {formatInsightsCurrency(row().costUsd, state().currency)}
                                      </Text>
                                      <Text
                                        style={{
                                          width: 34,
                                          textAlign: 'right',
                                          fontSize: 11,
                                          color: p().mutedForeground,
                                          fontVariant: ['tabular-nums'],
                                        }}
                                      >
                                        {formatInsightsShare(row().share)}
                                      </Text>
                                    </View>
                                  </View>

                                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                    <Text
                                      style={{
                                        fontSize: 11,
                                        color: p().mutedForeground,
                                        flex: 1,
                                        minWidth: 0,
                                        numberOfLines: 1,
                                        textOverflow: 'ellipsis',
                                      }}
                                    >
                                      {row().dir || t('usageInsights.leaderboards.unknownProject')}
                                    </Text>
                                    <Text
                                      style={{
                                        fontSize: 11,
                                        color: p().mutedForeground,
                                        fontVariant: ['tabular-nums'],
                                        flexShrink: 0,
                                      }}
                                    >
                                      {`${formatInsightsCompact(row().totalTokens)} · ${row().sessions} ${t('usageInsights.units.sessions')}`}
                                    </Text>
                                  </View>

                                  <View
                                    style={{
                                      height: 3.5,
                                      borderRadius: 999,
                                      overflow: 'hidden',
                                      backgroundColor: p().dark
                                        ? 'rgba(255, 255, 255, 0.06)'
                                        : 'rgba(15, 23, 42, 0.06)',
                                    }}
                                  >
                                    <View
                                      style={{
                                        height: '100%',
                                        width: shareWidth(),
                                        borderRadius: 999,
                                        backgroundColor: alphaHex(p().info, 0.85),
                                      }}
                                    />
                                  </View>
                                </Button>
                              );
                            }}
                          </Each>
                        </View>
                      </If>
                    </View>
                  </View>

                  {/* Full 53-Week Activity Heatmap */}
                  <GlassActivityHeatmap
                    cells={() => state().analytics?.heatmap ?? []}
                    activeDays={() => state().analytics?.summary.activeDays ?? 0}
                    currentStreakDays={() => state().analytics?.summary.currentStreakDays ?? 0}
                    longestStreakDays={() => state().analytics?.summary.longestStreakDays ?? 0}
                    backfilling={() => Boolean(state().analytics?.meta.backfilling)}
                    currency={() => state().currency}
                  />
                </View>
              </If>
            </View>
          </If>

          {/* ============================================================== */}
          {/* TAB 2: SUBSCRIPTION LIMITS (套餐额度)                          */}
          {/* ============================================================== */}
          <If when={state().segment === 'limits'}>
            <View testID="desktop-usage-limits-panel" style={{ gap: 16 }}>
              {/* Floating Liquid Glass Controls Bar */}
              <View
                style={{
                  ...desktopGlassCardStyle(18),
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  flexDirection: 'row',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
                  <GlassSegmentedControl<UsageLimitsFilter>
                    options={limitsFilterOptions}
                    value={() => state().limitsFilter}
                    onChange={f => owner.setLimitsFilter(f)}
                    size="sm"
                    ariaLabel={t('usageInsights.limits.filterLabel')}
                  />

                  <If when={lowQuotaCount() > 0}>
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 6,
                        borderRadius: 999,
                        paddingHorizontal: 10,
                        paddingVertical: 4,
                        backgroundColor: alphaHex(p().warning, p().dark ? 0.16 : 0.13),
                      }}
                    >
                      <Icon name="alert" size={13} color={p().warning} />
                      <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().warning }}>
                        {t('usageInsights.limits.lowBanner', { count: lowQuotaCount() })}
                      </Text>
                    </View>
                  </If>
                </View>

                <GlassSegmentedControl<'remaining' | 'usage'>
                  options={limitsModeOptions}
                  value={() => state().limitsDisplayMode}
                  onChange={m => {
                    owner.setLimitsDisplayMode(m);
                    triggerReveal();
                  }}
                  size="sm"
                  ariaLabel={t('usageInsights.limits.modeLabel')}
                />
              </View>

              {/* Loading Skeleton Grid */}
              <If when={state().usage.refreshing && rankedCards().length === 0}>
                <View style={{ flexDirection: isTwoColLimits() ? 'row' : 'column', gap: 16 }}>
                  <View
                    style={{
                      ...desktopGlassCardStyle(22),
                      flex: 1,
                      height: 196,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <DesktopSpinner name="loader-4" size={20} color={p().mutedForeground} />
                  </View>
                  <View
                    style={{
                      ...desktopGlassCardStyle(22),
                      flex: 1,
                      height: 196,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <DesktopSpinner name="loader-4" size={20} color={p().mutedForeground} />
                  </View>
                </View>
              </If>

              {/* Empty State: No Subscription Quotas Connected */}
              <If when={!state().usage.refreshing && rankedCards().length === 0}>
                <View
                  style={{
                    ...desktopGlassCardStyle(24),
                    paddingHorizontal: 28,
                    paddingVertical: 56,
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 12,
                  }}
                >
                  <View
                    style={{
                      width: 48,
                      height: 48,
                      borderRadius: 16,
                      backgroundColor: desktopGlassInsetFill(),
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Icon name="pulse" size={22} color={p().mutedForeground} />
                  </View>
                  <View style={{ alignItems: 'center', gap: 5 }}>
                    <Text style={{ fontSize: 15, fontWeight: '600', color: p().foreground }}>
                      {t('usageInsights.limits.emptyTitle')}
                    </Text>
                    <Text
                      style={{
                        fontSize: 12.5,
                        color: p().mutedForeground,
                        textAlign: 'center',
                        maxWidth: 420,
                        lineHeight: 19,
                      }}
                    >
                      {t('usageInsights.limits.emptyDescription')}
                    </Text>
                  </View>
                  <Button
                    testID="desktop-usage-configure-providers"
                    style={{
                      marginTop: 4,
                      height: 34,
                      paddingHorizontal: 16,
                      borderRadius: 999,
                      backgroundColor: p().foreground,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 7,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ opacity: 0.88 }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                    onPress={() => desktopOpenSettings({ page: 'usage' })}
                  >
                    <Icon name="settings-3" size={14} color={p().background} />
                    <Text style={{ fontSize: 12.5, fontWeight: '600', color: p().background }}>
                      {t('usageInsights.actions.configureProviders')}
                    </Text>
                  </Button>
                </View>
              </If>

              {/* Filter Empty State */}
              <If when={rankedCards().length > 0 && visibleQuotaCards().length === 0}>
                <View
                  style={{
                    ...desktopGlassCardStyle(22),
                    paddingHorizontal: 24,
                    paddingVertical: 44,
                    alignItems: 'center',
                  }}
                >
                  <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                    {t('usageInsights.limits.filterEmpty')}
                  </Text>
                </View>
              </If>

              {/* 2-Column Urgency-Sorted Liquid Glass Quota Cards */}
              <If when={visibleQuotaCards().length > 0}>
                <View style={{ gap: 16 }}>
                  <Each of={quotaCardRows()} key={row => row.map(c => c.result.providerId).join('|')}>
                    {row => (
                      <View style={{ flexDirection: isTwoColLimits() ? 'row' : 'column', gap: 16 }}>
                        <Each of={row()} key={card => card.result.providerId}>
                          {card => {
                            const expanded = computed(() =>
                              Boolean(expandedProviders()[card().result.providerId]),
                            );
                            const canExpand = computed(
                              () => card().accounts.length > 1 || card().modelCount > 0,
                            );
                            const badgeColor = computed(() =>
                              resolveQuotaToneColor(card().minRemainingPercent, palette()),
                            );
                            const modelEntries = computed(() =>
                              Object.entries(card().result.usage?.models ?? {}).slice(0, 8),
                            );

                            return (
                              <View
                                testID={`desktop-usage-limit-card-${card().result.providerId}`}
                                style={{
                                  ...desktopGlassCardStyle(22),
                                  flex: 1,
                                  minWidth: 0,
                                  padding: 22,
                                  justifyContent: 'space-between',
                                  gap: 16,
                                  ...(card().hasLowQuota
                                    ? {
                                        backgroundImage: p().dark
                                          ? `linear-gradient(160deg, ${alphaHex(p().warning, 0.12)} 0%, rgba(255, 255, 255, 0.02) 48%, rgba(0, 0, 0, 0.03) 100%)`
                                          : `linear-gradient(160deg, ${alphaHex(p().warning, 0.11)} 0%, rgba(255, 255, 255, 0.56) 52%, rgba(255, 255, 255, 0.44) 100%)`,
                                      }
                                    : {}),
                                }}
                              >
                                <View style={{ gap: 16 }}>
                                  {/* Card Header */}
                                  <View
                                    style={{
                                      flexDirection: 'row',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      gap: 10,
                                    }}
                                  >
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 11, flex: 1, minWidth: 0 }}>
                                      <View
                                        style={{
                                          width: 36,
                                          height: 36,
                                          borderRadius: 11,
                                          backgroundColor: desktopGlassInsetFill(),
                                          alignItems: 'center',
                                          justifyContent: 'center',
                                          flexShrink: 0,
                                        }}
                                      >
                                        <HeaderProviderLogo
                                          providerID={card().result.providerId.replace(/^magpie:/, '')}
                                        />
                                      </View>
                                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                          <Text
                                            style={{
                                              fontSize: 14.5,
                                              fontWeight: '600',
                                              letterSpacing: -0.2,
                                              color: p().foreground,
                                              flexShrink: 1,
                                              numberOfLines: 1,
                                              textOverflow: 'ellipsis',
                                            }}
                                          >
                                            {card().result.providerName}
                                          </Text>
                                          <If when={card().isMagpie}>
                                            <View
                                              style={{
                                                borderRadius: 6,
                                                paddingHorizontal: 6,
                                                paddingVertical: 1.5,
                                                backgroundColor: alphaHex(p().primary, 0.14),
                                                flexShrink: 0,
                                              }}
                                            >
                                              <Text style={{ fontSize: 10, fontWeight: '600', color: p().primary }}>
                                                Magpie
                                              </Text>
                                            </View>
                                          </If>
                                        </View>
                                        <If when={card().accounts.length > 0}>
                                          <Text
                                            style={{
                                              fontSize: 11.5,
                                              color: p().mutedForeground,
                                              numberOfLines: 1,
                                              textOverflow: 'ellipsis',
                                            }}
                                          >
                                            {card().accounts.length === 1
                                              ? [card().accounts[0].name, card().accounts[0].plan]
                                                  .filter(Boolean)
                                                  .join(' · ')
                                              : t('usageInsights.limits.accountCount', {
                                                  count: card().accounts.length,
                                                })}
                                          </Text>
                                        </If>
                                      </View>
                                    </View>

                                    <If when={card().minRemainingPercent !== null}>
                                      <View
                                        style={{
                                          borderRadius: 999,
                                          paddingHorizontal: 10,
                                          paddingVertical: 4,
                                          backgroundColor: alphaHex(badgeColor(), p().dark ? 0.17 : 0.13),
                                          flexShrink: 0,
                                        }}
                                      >
                                        <Text
                                          style={{
                                            fontSize: 12,
                                            fontWeight: '600',
                                            color: badgeColor(),
                                            fontVariant: ['tabular-nums'],
                                          }}
                                        >
                                          {state().limitsDisplayMode === 'remaining'
                                            ? `${card().minRemainingPercent}% ${t('usageInsights.limits.leftShort')}`
                                            : `${100 - card().minRemainingPercent!}% ${t('usageInsights.limits.usedShort')}`}
                                        </Text>
                                      </View>
                                    </If>
                                  </View>

                                  {/* Card Body: Dual-Track Apple Segmented Tick Meters */}
                                  <If when={!card().result.ok && card().primaryWindows.length === 0}>
                                    <View
                                      style={{
                                        borderRadius: 12,
                                        paddingHorizontal: 12,
                                        paddingVertical: 10,
                                        backgroundColor: alphaHex(p().error, p().dark ? 0.13 : 0.08),
                                      }}
                                    >
                                      <Text style={{ fontSize: 12, color: p().error }}>
                                        {card().result.error || t('usageInsights.limits.fetchFailed')}
                                      </Text>
                                    </View>
                                  </If>

                                  <If when={card().result.ok && card().primaryWindows.length === 0}>
                                    <View
                                      style={{
                                        borderRadius: 12,
                                        paddingHorizontal: 12,
                                        paddingVertical: 16,
                                        backgroundColor: desktopGlassInsetFill(),
                                        alignItems: 'center',
                                      }}
                                    >
                                      <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                                        {t('usageInsights.limits.noActiveWindow')}
                                      </Text>
                                    </View>
                                  </If>

                                  <If when={card().primaryWindows.length > 0}>
                                    <View style={{ gap: 14 }}>
                                      <Each of={card().primaryWindows} key={w => w.key}>
                                        {win => (
                                          <LiquidTickMeter
                                            windowEntry={win()}
                                            mode={() => state().limitsDisplayMode}
                                            now={() => state().usage.now}
                                            palette={palette}
                                            reveal={reveal}
                                          />
                                        )}
                                      </Each>
                                    </View>
                                  </If>
                                </View>

                                {/* Expandable Multi-Account or Model Quotas */}
                                <If when={canExpand()}>
                                  <View
                                    style={{
                                      borderTopWidth: 0.5,
                                      borderTopColor: desktopGlassDividerColor(),
                                      paddingTop: 12,
                                      gap: 10,
                                    }}
                                  >
                                    <Button
                                      testID={`desktop-usage-limit-expand-${card().result.providerId}`}
                                      style={{
                                        flexDirection: 'row',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        paddingHorizontal: 6,
                                        paddingVertical: 4,
                                        borderRadius: 8,
                                        ...DESKTOP_BTN_TRANSITION,
                                      }}
                                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                      onPress={() => toggleExpanded(card().result.providerId)}
                                    >
                                      <Text style={{ fontSize: 12, fontWeight: '500', color: p().mutedForeground }}>
                                        {card().accounts.length > 1
                                          ? t('usageInsights.limits.viewAccounts', { count: card().accounts.length })
                                          : t('usageInsights.limits.viewModels', { count: card().modelCount })}
                                      </Text>
                                      <Icon
                                        name={expanded() ? 'arrow-up-s' : 'arrow-down-s'}
                                        size={15}
                                        color={p().mutedForeground}
                                      />
                                    </Button>

                                    <If when={expanded()}>
                                      <View style={{ gap: 10 }}>
                                        <If when={card().accounts.length > 1}>
                                          <Each of={card().accounts} key={acc => acc.id}>
                                            {acc => (
                                              <View
                                                style={{
                                                  borderRadius: 14,
                                                  padding: 13,
                                                  backgroundColor: desktopGlassInsetFill(),
                                                  gap: 10,
                                                }}
                                              >
                                                <View
                                                  style={{
                                                    flexDirection: 'row',
                                                    alignItems: 'center',
                                                    justifyContent: 'space-between',
                                                    gap: 8,
                                                  }}
                                                >
                                                  <Text
                                                    style={{
                                                      fontSize: 12,
                                                      fontWeight: '600',
                                                      color: p().foreground,
                                                      flex: 1,
                                                      numberOfLines: 1,
                                                      textOverflow: 'ellipsis',
                                                    }}
                                                  >
                                                    {acc().name || acc().user || acc().id}
                                                  </Text>
                                                  <If when={Boolean(acc().plan)}>
                                                    <View
                                                      style={{
                                                        borderRadius: 6,
                                                        paddingHorizontal: 6,
                                                        paddingVertical: 1.5,
                                                        backgroundColor: desktopGlassInsetFill(),
                                                      }}
                                                    >
                                                      <Text style={{ fontSize: 10, color: p().mutedForeground }}>
                                                        {acc().plan ?? ''}
                                                      </Text>
                                                    </View>
                                                  </If>
                                                </View>
                                                <View style={{ gap: 10 }}>
                                                  <Each of={Object.entries(acc().windows ?? {})} key={pair => pair[0]}>
                                                    {pair => (
                                                      <LiquidTickMeter
                                                        windowEntry={{
                                                          key: pair()[0],
                                                          label: pair()[1].label || pair()[0],
                                                          window: pair()[1],
                                                          remainingPercent: clampUsagePercent(pair()[1].remainingPercent),
                                                          usedPercent: clampUsagePercent(pair()[1].usedPercent),
                                                        }}
                                                        mode={() => state().limitsDisplayMode}
                                                        now={() => state().usage.now}
                                                        palette={palette}
                                                        reveal={reveal}
                                                      />
                                                    )}
                                                  </Each>
                                                </View>
                                              </View>
                                            )}
                                          </Each>
                                        </If>

                                        <If when={card().accounts.length <= 1 && modelEntries().length > 0}>
                                          <Each of={modelEntries()} key={entry => entry[0]}>
                                            {entry => (
                                              <View
                                                style={{
                                                  borderRadius: 14,
                                                  padding: 13,
                                                  backgroundColor: desktopGlassInsetFill(),
                                                  gap: 10,
                                                }}
                                              >
                                                <Text
                                                  style={{
                                                    fontSize: 12,
                                                    fontWeight: '600',
                                                    color: p().foreground,
                                                    numberOfLines: 1,
                                                    textOverflow: 'ellipsis',
                                                  }}
                                                >
                                                  {entry()[0]}
                                                </Text>
                                                <View style={{ gap: 10 }}>
                                                  <Each
                                                    of={Object.entries(entry()[1].windows ?? {})}
                                                    key={pair => pair[0]}
                                                  >
                                                    {pair => (
                                                      <LiquidTickMeter
                                                        windowEntry={{
                                                          key: pair()[0],
                                                          label: pair()[1].label || pair()[0],
                                                          window: pair()[1],
                                                          remainingPercent: clampUsagePercent(pair()[1].remainingPercent),
                                                          usedPercent: clampUsagePercent(pair()[1].usedPercent),
                                                        }}
                                                        mode={() => state().limitsDisplayMode}
                                                        now={() => state().usage.now}
                                                        palette={palette}
                                                        reveal={reveal}
                                                      />
                                                    )}
                                                  </Each>
                                                </View>
                                              </View>
                                            )}
                                          </Each>
                                        </If>
                                      </View>
                                    </If>
                                  </View>
                                </If>
                              </View>
                            );
                          }}
                        </Each>
                        {/* Keep odd final card half-width in 2-col grid instead of stretching */}
                        <If when={isTwoColLimits() && row().length === 1}>
                          <View style={{ flex: 1 }} />
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
