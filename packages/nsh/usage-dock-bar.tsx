import { cleanup, colorScheme, computed, effect, lifecycle, nativeComponent, platform, reduceMotion, signal, Text, token, untracked, View, type ViewStyle } from 'nsh';
import { Button } from 'nsh/base';
import { androidFloatingSurface } from './glass-surface';
import { t } from './i18n';
import { androidFloatingTabBar } from './native-density';
import { app, captureHostOperation, epoch } from './state';
import { loadUsageCurrencyPreference, usageDisplayCurrency } from './usage-currency';
import { loadUsageInsightsCache, readCachedUsageAnalytics, writeCachedUsageAnalytics } from './usage-insights-cache';
import {
  buildUsageAnalyticsRequestPath,
  formatInsightsCompactOrbCurrency,
  isUsageAnalyticsResponse,
  isUsageHeroSummaryFresh,
  publishUsageHeroSummary,
  readCachedUsageHeroSummary,
  resolveUsageOrbTone,
  subscribeUsageHeroSummary,
  summarizeUsageHero,
  type UsageHeroSummary,
  type UsageOrbTone,
} from './usage-insights-core';

const NativeUsageOrbGlass = nativeComponent<{ tint: string }, { ready: Record<never, never> }>(
  'yuri.usage.orb.glass', { props: ['tint'], events: ['ready'] },
);

interface OrbVisualPalette {
  /** Comma-separated `r,g,b,a` tuple passed atomically to native interactive UIGlassEffect. */
  glassTintTuple: string;
  selectedGlassTintTuple: string;
  glassTint: string;
  selectedGlassTint: string;
  fallbackBg: string;
  fallbackBorder: string;
  sheen: string;
  selectedSheen: string;
  selectedDiscBg: string;
  selectedDiscBorder: string;
  barTop: string;
  barBottom: string;
  ink: string;
  selectedInk: string;
  androidBorder: string;
  androidSelectedBg: string;
}

const ORB_PALETTES: Record<UsageOrbTone, { light: OrbVisualPalette; dark: OrbVisualPalette }> = {
  idle: {
    light: {
      glassTintTuple: '10,132,255,0.12',
      selectedGlassTintTuple: '10,132,255,0.24',
      glassTint: 'rgba(10, 132, 255, 0.12)',
      selectedGlassTint: 'rgba(10, 132, 255, 0.24)',
      fallbackBg: 'rgba(242, 248, 255, 0.86)',
      fallbackBorder: 'rgba(10, 132, 255, 0.22)',
      sheen: 'radial-gradient(circle at 28% 18%, rgba(125, 211, 252, 0.30), rgba(59, 130, 246, 0.04) 60%, transparent 82%)',
      selectedSheen: 'radial-gradient(circle at 28% 16%, rgba(186, 230, 253, 0.44), rgba(10, 132, 255, 0.12) 64%, transparent 86%)',
      selectedDiscBg: 'rgba(255, 255, 255, 0.56)',
      selectedDiscBorder: 'rgba(10, 132, 255, 0.34)',
      barTop: '#38BDF8',
      barBottom: '#007AFF',
      ink: '#0055B8',
      selectedInk: '#004099',
      androidBorder: 'rgba(0, 122, 255, 0.36)',
      androidSelectedBg: 'rgba(0, 122, 255, 0.16)',
    },
    dark: {
      glassTintTuple: '56,189,248,0.16',
      selectedGlassTintTuple: '56,189,248,0.30',
      glassTint: 'rgba(56, 189, 248, 0.16)',
      selectedGlassTint: 'rgba(56, 189, 248, 0.30)',
      fallbackBg: 'rgba(24, 34, 48, 0.82)',
      fallbackBorder: 'rgba(125, 211, 252, 0.28)',
      sheen: 'radial-gradient(circle at 28% 18%, rgba(125, 211, 252, 0.24), rgba(56, 189, 248, 0.05) 60%, transparent 82%)',
      selectedSheen: 'radial-gradient(circle at 28% 16%, rgba(186, 230, 253, 0.36), rgba(56, 189, 248, 0.14) 64%, transparent 86%)',
      selectedDiscBg: 'rgba(56, 189, 248, 0.20)',
      selectedDiscBorder: 'rgba(125, 211, 252, 0.44)',
      barTop: '#BAE6FD',
      barBottom: '#38BDF8',
      ink: '#7DD3FC',
      selectedInk: '#E0F2FE',
      androidBorder: 'rgba(56, 189, 248, 0.42)',
      androidSelectedBg: 'rgba(56, 189, 248, 0.22)',
    },
  },
  calm: {
    light: {
      glassTintTuple: '16,185,129,0.15',
      selectedGlassTintTuple: '16,185,129,0.28',
      glassTint: 'rgba(16, 185, 129, 0.15)',
      selectedGlassTint: 'rgba(16, 185, 129, 0.28)',
      fallbackBg: 'rgba(238, 252, 246, 0.86)',
      fallbackBorder: 'rgba(16, 185, 129, 0.26)',
      sheen: 'radial-gradient(circle at 28% 18%, rgba(110, 231, 183, 0.34), rgba(16, 185, 129, 0.05) 60%, transparent 82%)',
      selectedSheen: 'radial-gradient(circle at 28% 16%, rgba(167, 243, 208, 0.48), rgba(16, 185, 129, 0.14) 64%, transparent 86%)',
      selectedDiscBg: 'rgba(255, 255, 255, 0.56)',
      selectedDiscBorder: 'rgba(16, 185, 129, 0.38)',
      barTop: '#34D399',
      barBottom: '#059669',
      ink: '#047857',
      selectedInk: '#065F46',
      androidBorder: 'rgba(16, 185, 129, 0.40)',
      androidSelectedBg: 'rgba(16, 185, 129, 0.16)',
    },
    dark: {
      glassTintTuple: '52,211,153,0.18',
      selectedGlassTintTuple: '52,211,153,0.32',
      glassTint: 'rgba(52, 211, 153, 0.18)',
      selectedGlassTint: 'rgba(52, 211, 153, 0.32)',
      fallbackBg: 'rgba(16, 40, 34, 0.82)',
      fallbackBorder: 'rgba(110, 231, 183, 0.28)',
      sheen: 'radial-gradient(circle at 28% 18%, rgba(110, 231, 183, 0.26), rgba(16, 185, 129, 0.06) 60%, transparent 82%)',
      selectedSheen: 'radial-gradient(circle at 28% 16%, rgba(167, 243, 208, 0.38), rgba(52, 211, 153, 0.16) 64%, transparent 86%)',
      selectedDiscBg: 'rgba(52, 211, 153, 0.20)',
      selectedDiscBorder: 'rgba(110, 231, 183, 0.46)',
      barTop: '#A7F3D0',
      barBottom: '#10B981',
      ink: '#6EE7B7',
      selectedInk: '#D1FAE5',
      androidBorder: 'rgba(52, 211, 153, 0.44)',
      androidSelectedBg: 'rgba(52, 211, 153, 0.22)',
    },
  },
  active: {
    light: {
      glassTintTuple: '10,132,255,0.15',
      selectedGlassTintTuple: '10,132,255,0.28',
      glassTint: 'rgba(10, 132, 255, 0.15)',
      selectedGlassTint: 'rgba(10, 132, 255, 0.28)',
      fallbackBg: 'rgba(238, 246, 255, 0.86)',
      fallbackBorder: 'rgba(10, 132, 255, 0.26)',
      sheen: 'radial-gradient(circle at 28% 18%, rgba(125, 211, 252, 0.36), rgba(10, 132, 255, 0.05) 60%, transparent 82%)',
      selectedSheen: 'radial-gradient(circle at 28% 16%, rgba(186, 230, 253, 0.48), rgba(10, 132, 255, 0.14) 64%, transparent 86%)',
      selectedDiscBg: 'rgba(255, 255, 255, 0.56)',
      selectedDiscBorder: 'rgba(10, 132, 255, 0.38)',
      barTop: '#38BDF8',
      barBottom: '#0066E6',
      ink: '#0052B4',
      selectedInk: '#003D8C',
      androidBorder: 'rgba(10, 132, 255, 0.40)',
      androidSelectedBg: 'rgba(10, 132, 255, 0.16)',
    },
    dark: {
      glassTintTuple: '56,189,248,0.19',
      selectedGlassTintTuple: '56,189,248,0.34',
      glassTint: 'rgba(56, 189, 248, 0.19)',
      selectedGlassTint: 'rgba(56, 189, 248, 0.34)',
      fallbackBg: 'rgba(18, 34, 52, 0.82)',
      fallbackBorder: 'rgba(125, 211, 252, 0.30)',
      sheen: 'radial-gradient(circle at 28% 18%, rgba(125, 211, 252, 0.28), rgba(10, 132, 255, 0.07) 60%, transparent 82%)',
      selectedSheen: 'radial-gradient(circle at 28% 16%, rgba(186, 230, 253, 0.40), rgba(56, 189, 248, 0.16) 64%, transparent 86%)',
      selectedDiscBg: 'rgba(56, 189, 248, 0.22)',
      selectedDiscBorder: 'rgba(125, 211, 252, 0.48)',
      barTop: '#BAE6FD',
      barBottom: '#0EA5E9',
      ink: '#7DD3FC',
      selectedInk: '#E0F2FE',
      androidBorder: 'rgba(56, 189, 248, 0.44)',
      androidSelectedBg: 'rgba(56, 189, 248, 0.22)',
    },
  },
  warm: {
    light: {
      glassTintTuple: '245,158,11,0.17',
      selectedGlassTintTuple: '245,158,11,0.31',
      glassTint: 'rgba(245, 158, 11, 0.17)',
      selectedGlassTint: 'rgba(245, 158, 11, 0.31)',
      fallbackBg: 'rgba(255, 249, 236, 0.88)',
      fallbackBorder: 'rgba(245, 158, 11, 0.30)',
      sheen: 'radial-gradient(circle at 28% 18%, rgba(253, 224, 71, 0.38), rgba(249, 115, 22, 0.06) 60%, transparent 82%)',
      selectedSheen: 'radial-gradient(circle at 28% 16%, rgba(254, 240, 138, 0.52), rgba(245, 158, 11, 0.16) 64%, transparent 86%)',
      selectedDiscBg: 'rgba(255, 255, 255, 0.58)',
      selectedDiscBorder: 'rgba(245, 158, 11, 0.42)',
      barTop: '#F59E0B',
      barBottom: '#EA580C',
      ink: '#9A3412',
      selectedInk: '#7C2D12',
      androidBorder: 'rgba(245, 158, 11, 0.46)',
      androidSelectedBg: 'rgba(245, 158, 11, 0.18)',
    },
    dark: {
      glassTintTuple: '251,191,36,0.20',
      selectedGlassTintTuple: '251,191,36,0.34',
      glassTint: 'rgba(251, 191, 36, 0.20)',
      selectedGlassTint: 'rgba(251, 191, 36, 0.34)',
      fallbackBg: 'rgba(48, 34, 16, 0.84)',
      fallbackBorder: 'rgba(252, 211, 77, 0.32)',
      sheen: 'radial-gradient(circle at 28% 18%, rgba(253, 224, 71, 0.28), rgba(249, 115, 22, 0.07) 60%, transparent 82%)',
      selectedSheen: 'radial-gradient(circle at 28% 16%, rgba(254, 240, 138, 0.42), rgba(251, 191, 36, 0.18) 64%, transparent 86%)',
      selectedDiscBg: 'rgba(251, 191, 36, 0.20)',
      selectedDiscBorder: 'rgba(253, 224, 71, 0.48)',
      barTop: '#FEF08A',
      barBottom: '#F97316',
      ink: '#FDE047',
      selectedInk: '#FEF9C3',
      androidBorder: 'rgba(251, 191, 36, 0.48)',
      androidSelectedBg: 'rgba(251, 191, 36, 0.22)',
    },
  },
  peak: {
    light: {
      glassTintTuple: '244,63,94,0.16',
      selectedGlassTintTuple: '244,63,94,0.30',
      glassTint: 'rgba(244, 63, 94, 0.16)',
      selectedGlassTint: 'rgba(244, 63, 94, 0.30)',
      fallbackBg: 'rgba(255, 241, 244, 0.88)',
      fallbackBorder: 'rgba(244, 63, 94, 0.28)',
      sheen: 'radial-gradient(circle at 28% 18%, rgba(253, 164, 175, 0.38), rgba(244, 63, 94, 0.06) 60%, transparent 82%)',
      selectedSheen: 'radial-gradient(circle at 28% 16%, rgba(254, 205, 211, 0.52), rgba(244, 63, 94, 0.16) 64%, transparent 86%)',
      selectedDiscBg: 'rgba(255, 255, 255, 0.58)',
      selectedDiscBorder: 'rgba(244, 63, 94, 0.40)',
      barTop: '#FB7185',
      barBottom: '#E11D48',
      ink: '#9F1239',
      selectedInk: '#881337',
      androidBorder: 'rgba(244, 63, 94, 0.44)',
      androidSelectedBg: 'rgba(244, 63, 94, 0.16)',
    },
    dark: {
      glassTintTuple: '251,113,133,0.20',
      selectedGlassTintTuple: '251,113,133,0.34',
      glassTint: 'rgba(251, 113, 133, 0.20)',
      selectedGlassTint: 'rgba(251, 113, 133, 0.34)',
      fallbackBg: 'rgba(50, 20, 28, 0.84)',
      fallbackBorder: 'rgba(253, 164, 175, 0.32)',
      sheen: 'radial-gradient(circle at 28% 18%, rgba(253, 164, 175, 0.28), rgba(244, 63, 94, 0.07) 60%, transparent 82%)',
      selectedSheen: 'radial-gradient(circle at 28% 16%, rgba(254, 205, 211, 0.42), rgba(251, 113, 133, 0.18) 64%, transparent 86%)',
      selectedDiscBg: 'rgba(251, 113, 133, 0.22)',
      selectedDiscBorder: 'rgba(253, 164, 175, 0.48)',
      barTop: '#FECDD3',
      barBottom: '#F43F5E',
      ink: '#FDA4AF',
      selectedInk: '#FFE4E6',
      androidBorder: 'rgba(251, 113, 133, 0.46)',
      androidSelectedBg: 'rgba(251, 113, 133, 0.22)',
    },
  },
};

const EQUALIZER_BAR_HEIGHTS = [8, 15, 11] as const;

/** Same request the Usage page makes for its default 24h view, so both share one cached answer. */
const HERO_ANALYTICS_PATH = () => buildUsageAnalyticsRequestPath({
  range: '24h', groupBy: 'provider', provider: null, model: null, project: null,
});

/**
 * Detached bottom-right circular Liquid Glass Usage Tab orb sitting beside the Home TabBar.
 * Acts as an independent 5th root tab (never pushes a subpage), pairing a chromatic 3-bar glyph
 * with today's compact 24h spend, spend-temperature interactive iOS 26 UIGlassEffect, and native spring motion.
 */
export function UsageDockBar(props: { active: boolean; selected: boolean; onSelect: () => void }) {
  const hostIdentityKey = computed(() => {
    const conn = app.connection();
    return conn ? JSON.stringify([conn.id, conn.url, conn.authorizationID]) : null;
  });
  const summary = signal<UsageHeroSummary | null>(readCachedUsageHeroSummary(untracked(hostIdentityKey)));
  const entered = signal(reduceMotion());
  const entranceSettled = signal(reduceMotion());
  const pressed = signal(false);
  const glassReady = signal(false);
  const spendRevealed = signal(Boolean(untracked(summary)?.hasAnalytics) || reduceMotion());
  let fetchToken = 0;
  let enterTimer: ReturnType<typeof setTimeout> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let spendTimer: ReturnType<typeof setTimeout> | undefined;

  cleanup(() => {
    if (enterTimer !== undefined) clearTimeout(enterTimer);
    if (settleTimer !== undefined) clearTimeout(settleTimer);
    if (spendTimer !== undefined) clearTimeout(spendTimer);
  });

  cleanup(subscribeUsageHeroSummary(next => {
    if (next.identityKey === untracked(hostIdentityKey)) summary.set(next);
  }));

  // Warms the Usage page's durable cache at launch and lets the orb show the last known spend at once.
  effect(() => {
    const identityKey = hostIdentityKey();
    if (!identityKey) return;
    void loadUsageInsightsCache(identityKey).then(() => {
      if (readCachedUsageHeroSummary(identityKey)) return;
      // fetchedAt 0 keeps the remembered spend stale, so the next visible pass still revalidates it.
      const remembered = summarizeUsageHero(identityKey, readCachedUsageAnalytics(identityKey, HERO_ANALYTICS_PATH()), 0);
      if (remembered) publishUsageHeroSummary(remembered);
    });
  });

  // Entrance choreography: pop in as HomeReveal opens down to the bottom dock.
  effect(() => {
    const reduced = reduceMotion();
    const isActive = props.active;
    if (reduced) {
      if (enterTimer !== undefined) { clearTimeout(enterTimer); enterTimer = undefined; }
      if (settleTimer !== undefined) { clearTimeout(settleTimer); settleTimer = undefined; }
      entered.set(true);
      entranceSettled.set(true);
      spendRevealed.set(true);
      return;
    }
    if (!isActive || untracked(entered) || enterTimer !== undefined) return;
    enterTimer = setTimeout(() => {
      enterTimer = undefined;
      entered.set(true);
      settleTimer = setTimeout(() => {
        settleTimer = undefined;
        entranceSettled.set(true);
      }, 420);
    }, 140);
  });

  effect(() => {
    const identityKey = hostIdentityKey();
    const isVisible = props.active && app.online() && lifecycle() === 'active';
    app.runtimeScope();
    epoch();
    untracked(() => {
      const cached = readCachedUsageHeroSummary(identityKey);
      if (summary()?.identityKey !== identityKey || (cached && cached !== summary())) summary.set(cached);
      if (!isVisible || !identityKey || isUsageHeroSummaryFresh(cached)) return;
      const op = captureHostOperation();
      if (!op.current()) return;
      const ticket = ++fetchToken;
      void (async () => {
        try {
          const analyticsPath = HERO_ANALYTICS_PATH();
          const payload = await op.request(analyticsPath);
          if (ticket !== fetchToken || !op.current() || untracked(hostIdentityKey) !== identityKey) return;
          if (!isUsageAnalyticsResponse(payload)) return;
          writeCachedUsageAnalytics(identityKey, analyticsPath, payload);
          const next = summarizeUsageHero(identityKey, payload);
          if (next) publishUsageHeroSummary(next);
        } catch {
          /* Keep fallback tab label when analytics endpoint is unavailable. */
        }
      })();
    });
  });

  const dark = () => colorScheme() === 'dark';
  void loadUsageCurrencyPreference();
  const currency = usageDisplayCurrency;
  const orbTone = computed<UsageOrbTone>(() => {
    const data = summary();
    return resolveUsageOrbTone(data?.costUsd, Boolean(data?.hasAnalytics));
  });
  const visual = computed<OrbVisualPalette>(() => ORB_PALETTES[orbTone()][dark() ? 'dark' : 'light']);
  const orbLabel = computed(() => {
    const data = summary();
    if (!data?.hasAnalytics) return t('settings.page.usage.title');
    return formatInsightsCompactOrbCurrency(data.costUsd, currency());
  });

  // Pop the spend label smoothly whenever live spend arrives or crosses to a new formatted value/tier.
  let lastAnimatedLabel = untracked(orbLabel);
  effect(() => {
    const label = orbLabel();
    const hasAnalytics = Boolean(summary()?.hasAnalytics);
    if (label === lastAnimatedLabel) return;
    lastAnimatedLabel = label;
    if (!hasAnalytics || reduceMotion()) {
      spendRevealed.set(true);
      return;
    }
    spendRevealed.set(false);
    if (spendTimer !== undefined) clearTimeout(spendTimer);
    spendTimer = setTimeout(() => {
      spendTimer = undefined;
      spendRevealed.set(true);
    }, 32);
  });

  const isIos = platform.os === 'ios';
  const orbSize = isIos ? 62 : androidFloatingTabBar.height;
  const activeDiscSize = orbSize - (isIos ? 8 : androidFloatingTabBar.padding * 2);
  const barHeights = isIos ? EQUALIZER_BAR_HEIGHTS : androidFloatingTabBar.orbBarHeights;
  const barWidth = isIos ? 3.5 : androidFloatingTabBar.orbBarWidth;
  const barGap = isIos ? 2.5 : androidFloatingTabBar.orbBarGap;
  const barTrackHeight = isIos ? 16 : androidFloatingTabBar.orbBarTrackHeight;
  const hasIos26Glass = isIos && Number.parseInt(platform.version, 10) >= 26;
  const nativeGlassTint = () => (props.selected ? visual().selectedGlassTintTuple : visual().glassTintTuple);

  const entranceWrapperStyle = (): ViewStyle => ({
    opacity: entered() ? 1 : 0,
    transform: entered()
      ? [{ translateY: 0 }, { scale: 1 }]
      : [{ translateY: 24 }, { scale: 0.56 }],
    ...(reduceMotion()
      ? {}
      : {
        transitionProperty: 'opacity, transform',
        transitionTimingFunction: 'spring(290, 20)',
      }),
  });

  const containerStyle = (): ViewStyle => {
    const v = visual();
    // When native interactive UIGlassEffect owns the orb, let UIKit drive press gel-stretch/shimmer natively.
    const usesNativeInteractiveGlass = hasIos26Glass && glassReady();
    const scale = usesNativeInteractiveGlass
      ? (props.selected ? 1.03 : 1)
      : (pressed() ? 0.90 : props.selected ? 1.04 : 1);
    return {
      width: orbSize,
      height: orbSize,
      borderRadius: orbSize / 2,
      transform: [{ scale }],
      ...(reduceMotion()
        ? {}
        : {
          transitionProperty: 'transform',
          transitionTimingFunction: 'spring(420, 22)',
        }),
      ...(platform.os === 'android'
        ? {
          ...androidFloatingSurface(),
          borderColor: v.androidBorder,
        }
        : usesNativeInteractiveGlass
          ? {
            backgroundColor: 'transparent',
          }
          : hasIos26Glass
            ? {
              glassEffect: 'regular' as const,
              glassTintColor: props.selected ? v.selectedGlassTint : v.glassTint,
              borderCurve: 'continuous' as const,
            }
            : {
              backgroundColor: v.fallbackBg,
              borderWidth: 0.5,
              borderColor: v.fallbackBorder,
              borderCurve: 'continuous' as const,
              backdropFilter: 'blur(24px) saturate(190%)',
              boxShadow: dark()
                ? '0 10px 26px -6px rgba(0, 0, 0, 0.55)'
                : '0 8px 24px -6px rgba(0, 0, 0, 0.12)',
            }),
    };
  };

  const sheenOverlayStyle = (): ViewStyle => ({
    position: 'absolute',
    left: 0,
    top: 0,
    width: orbSize,
    height: orbSize,
    borderRadius: orbSize / 2,
    backgroundImage: props.selected ? visual().selectedSheen : visual().sheen,
    pointerEvents: 'none',
  });

  const activeDiscStyle = (): ViewStyle => {
    const v = visual();
    return {
      position: 'absolute',
      width: activeDiscSize,
      height: activeDiscSize,
      borderRadius: activeDiscSize / 2,
      backgroundColor: platform.os === 'android' ? v.androidSelectedBg : v.selectedDiscBg,
      borderWidth: 0.75,
      borderColor: v.selectedDiscBorder,
      opacity: props.selected ? 1 : 0,
      transform: [{ scale: props.selected ? 1 : 0.72 }],
      ...(reduceMotion()
        ? {}
        : {
          transitionProperty: 'opacity, transform',
          transitionTimingFunction: 'spring(360, 24)',
        }),
      ...(platform.os === 'android'
        ? {}
        : {
          boxShadow: dark()
            ? 'inset 0 0.75px 0 rgba(255, 255, 255, 0.28)'
            : 'inset 0 1px 0 rgba(255, 255, 255, 0.92), 0 2px 10px rgba(0, 0, 0, 0.06)',
        }),
      pointerEvents: 'none',
    };
  };

  const barStyle = (height: number, index: number): ViewStyle => {
    const v = visual();
    const scaleY = !entered() ? 0.2 : pressed() ? 0.88 : props.selected ? 1.07 : 1;
    return {
      width: barWidth,
      height,
      borderRadius: isIos ? 2 : 1.5,
      backgroundImage: `linear-gradient(180deg, ${v.barTop}, ${v.barBottom})`,
      opacity: entered() ? (props.selected ? 1 : 0.94) : 0,
      transformOrigin: '50% 100%',
      transform: [{ scaleY }],
      ...(reduceMotion()
        ? {}
        : {
          transitionProperty: 'opacity, transform',
          transitionDelay: entranceSettled() ? 0 : index * 55,
          transitionTimingFunction: 'spring(350, 18)',
        }),
    };
  };

  const spendMotionStyle = (): ViewStyle => ({
    opacity: spendRevealed() ? 1 : 0.3,
    transform: spendRevealed()
      ? [{ translateY: 0 }, { scale: 1 }]
      : [{ translateY: 4 }, { scale: 0.84 }],
    ...(reduceMotion()
      ? {}
      : {
        transitionProperty: 'opacity, transform',
        transitionTimingFunction: 'spring(340, 22)',
      }),
  });

  const fgColor = () => (props.selected ? visual().selectedInk : visual().ink);

  return <View style={entranceWrapperStyle()}>
    <View style={{ width: orbSize, height: orbSize, position: 'relative' }}>
      <If when={hasIos26Glass}>
        <NativeUsageOrbGlass class="absolute inset-0" tint={nativeGlassTint()} onReady={() => glassReady.set(true)} />
      </If>
      <Button
        testID="home-usage-dock"
        role="tab"
        selected={props.selected}
        accessibilityState={{ selected: props.selected }}
        class="items-center justify-center shrink-0 relative"
        style={containerStyle()}
        focusVisibleStyle={{ outlineColor: token('ring'), outlineWidth: 2 }}
        accessibilityLabel={t('usageInsights.title')}
        accessibilityHint={t('usageInsights.entry.description')}
        onPressDown={() => pressed.set(true)}
        onPressUp={() => pressed.set(false)}
        onPress={props.onSelect}
      >
        <View accessible={false} style={sheenOverlayStyle()} />
        <View accessible={false} style={activeDiscStyle()} />
        <View accessible={false} class="items-center justify-center" style={{ gap: isIos ? 3 : 2, maxWidth: orbSize - 8 }}>
          <View accessible={false} class="flex-row items-end justify-center" style={{ height: barTrackHeight, gap: barGap }}>
            {barHeights.map((height, index) => (
              <View accessible={false} style={barStyle(height, index)} />
            ))}
          </View>
          <View accessible={false} style={spendMotionStyle()}>
            <Text testID="home-usage-dock-spend" style={{
              fontSize: isIos ? 10.5 : androidFloatingTabBar.orbLabelSize,
              fontWeight: '700',
              lineHeight: isIos ? 13 : androidFloatingTabBar.orbLabelLineHeight,
              letterSpacing: -0.2,
              color: fgColor(),
              fontVariant: ['tabular-nums'],
              numberOfLines: 1,
            }}>{orbLabel()}</Text>
          </View>
        </View>
      </Button>
    </View>
  </View>;
}
