import { cleanup, colorScheme, computed, effect, nativeComponent, platform, reduceMotion, Text, token, untracked, View, type ViewStyle } from 'nsh';
import { Button } from 'nsh/base';
import { androidFloatingSurface } from './glass-surface';
import { t } from './i18n';
import { createActive, createStore, createTimeout } from './kit';
import { androidFloatingTabBar } from './native-density';
import { app, captureHostOperation, epoch } from './state';
import { loadUsageCurrencyPreference, usageDisplayCurrency } from './usage-currency';
import { loadUsageInsightsCache, readCachedUsageAnalytics, usageHostCacheKey, writeCachedUsageAnalytics } from './usage-insights-cache';
import { buildUsageAnalyticsRequestPath, formatInsightsCompactOrbCurrency, isUsageAnalyticsResponse, isUsageHeroSummaryFresh, publishUsageHeroSummary, readCachedUsageHeroSummary, resolveUsageOrbTone, subscribeUsageHeroSummary, summarizeUsageHero, USAGE_HERO_CACHE_TTL_MS, type UsageHeroSummary, type UsageOrbTone } from './usage-insights-core';

const NativeUsageOrbGlass = nativeComponent<{ tint: string }, { ready: Record<never, never> }>('yuri.usage.orb.glass', { props: ['tint'], events: ['ready'] });

/** Builds the spend-temperature palette including comma-separated `r,g,b,a` tuples for native UIGlassEffect. */
const orbPalette = (
  tintRgb: string, a: readonly [string, string], fallbackBg: string, fallbackBorder: string, sheen: readonly [string, string, string, string],
  discBg: string, discBorder: string, bars: readonly [string, string], inks: readonly [string, string], android: readonly [string, string],
) => {
  const rgb = tintRgb.replace(/ /g, '');
  return {
    glassTintTuple: `${rgb},${a[0]}`, selectedGlassTintTuple: `${rgb},${a[1]}`, glassTint: `rgba(${tintRgb}, ${a[0]})`, selectedGlassTint: `rgba(${tintRgb}, ${a[1]})`,
    fallbackBg: `rgba(${fallbackBg})`, fallbackBorder: `rgba(${fallbackBorder})`,
    sheen: `radial-gradient(circle at 28% 18%, rgba(${sheen[0]}), rgba(${sheen[1]}) 60%, transparent 82%)`,
    selectedSheen: `radial-gradient(circle at 28% 16%, rgba(${sheen[2]}), rgba(${sheen[3]}) 64%, transparent 86%)`,
    selectedDiscBg: `rgba(${discBg})`, selectedDiscBorder: `rgba(${discBorder})`,
    barTop: bars[0], barBottom: bars[1], ink: inks[0], selectedInk: inks[1],
    androidBorder: `rgba(${android[0]})`, androidSelectedBg: `rgba(${android[1]})`,
  };
};
type OrbVisualPalette = ReturnType<typeof orbPalette>;

const ORB_PALETTES: Record<UsageOrbTone, { light: OrbVisualPalette; dark: OrbVisualPalette }> = {
  idle: {
    light: orbPalette('10, 132, 255', ['0.12', '0.24'], '242, 248, 255, 0.86', '10, 132, 255, 0.22', ['125, 211, 252, 0.30', '59, 130, 246, 0.04', '186, 230, 253, 0.44', '10, 132, 255, 0.12'], '255, 255, 255, 0.56', '10, 132, 255, 0.34', ['#38BDF8', '#007AFF'], ['#0055B8', '#004099'], ['0, 122, 255, 0.36', '0, 122, 255, 0.16']),
    dark: orbPalette('56, 189, 248', ['0.16', '0.30'], '24, 34, 48, 0.82', '125, 211, 252, 0.28', ['125, 211, 252, 0.24', '56, 189, 248, 0.05', '186, 230, 253, 0.36', '56, 189, 248, 0.14'], '56, 189, 248, 0.20', '125, 211, 252, 0.44', ['#BAE6FD', '#38BDF8'], ['#7DD3FC', '#E0F2FE'], ['56, 189, 248, 0.42', '56, 189, 248, 0.22']),
  },
  calm: {
    light: orbPalette('16, 185, 129', ['0.15', '0.28'], '238, 252, 246, 0.86', '16, 185, 129, 0.26', ['110, 231, 183, 0.34', '16, 185, 129, 0.05', '167, 243, 208, 0.48', '16, 185, 129, 0.14'], '255, 255, 255, 0.56', '16, 185, 129, 0.38', ['#34D399', '#059669'], ['#047857', '#065F46'], ['16, 185, 129, 0.40', '16, 185, 129, 0.16']),
    dark: orbPalette('52, 211, 153', ['0.18', '0.32'], '16, 40, 34, 0.82', '110, 231, 183, 0.28', ['110, 231, 183, 0.26', '16, 185, 129, 0.06', '167, 243, 208, 0.38', '52, 211, 153, 0.16'], '52, 211, 153, 0.20', '110, 231, 183, 0.46', ['#A7F3D0', '#10B981'], ['#6EE7B7', '#D1FAE5'], ['52, 211, 153, 0.44', '52, 211, 153, 0.22']),
  },
  active: {
    light: orbPalette('10, 132, 255', ['0.15', '0.28'], '238, 246, 255, 0.86', '10, 132, 255, 0.26', ['125, 211, 252, 0.36', '10, 132, 255, 0.05', '186, 230, 253, 0.48', '10, 132, 255, 0.14'], '255, 255, 255, 0.56', '10, 132, 255, 0.38', ['#38BDF8', '#0066E6'], ['#0052B4', '#003D8C'], ['10, 132, 255, 0.40', '10, 132, 255, 0.16']),
    dark: orbPalette('56, 189, 248', ['0.19', '0.34'], '18, 34, 52, 0.82', '125, 211, 252, 0.30', ['125, 211, 252, 0.28', '10, 132, 255, 0.07', '186, 230, 253, 0.40', '56, 189, 248, 0.16'], '56, 189, 248, 0.22', '125, 211, 252, 0.48', ['#BAE6FD', '#0EA5E9'], ['#7DD3FC', '#E0F2FE'], ['56, 189, 248, 0.44', '56, 189, 248, 0.22']),
  },
  warm: {
    light: orbPalette('245, 158, 11', ['0.17', '0.31'], '255, 249, 236, 0.88', '245, 158, 11, 0.30', ['253, 224, 71, 0.38', '249, 115, 22, 0.06', '254, 240, 138, 0.52', '245, 158, 11, 0.16'], '255, 255, 255, 0.58', '245, 158, 11, 0.42', ['#F59E0B', '#EA580C'], ['#9A3412', '#7C2D12'], ['245, 158, 11, 0.46', '245, 158, 11, 0.18']),
    dark: orbPalette('251, 191, 36', ['0.20', '0.34'], '48, 34, 16, 0.84', '252, 211, 77, 0.32', ['253, 224, 71, 0.28', '249, 115, 22, 0.07', '254, 240, 138, 0.42', '251, 191, 36, 0.18'], '251, 191, 36, 0.20', '253, 224, 71, 0.48', ['#FEF08A', '#F97316'], ['#FDE047', '#FEF9C3'], ['251, 191, 36, 0.48', '251, 191, 36, 0.22']),
  },
  peak: {
    light: orbPalette('244, 63, 94', ['0.16', '0.30'], '255, 241, 244, 0.88', '244, 63, 94, 0.28', ['253, 164, 175, 0.38', '244, 63, 94, 0.06', '254, 205, 211, 0.52', '244, 63, 94, 0.16'], '255, 255, 255, 0.58', '244, 63, 94, 0.40', ['#FB7185', '#E11D48'], ['#9F1239', '#881337'], ['244, 63, 94, 0.44', '244, 63, 94, 0.16']),
    dark: orbPalette('251, 113, 133', ['0.20', '0.34'], '50, 20, 28, 0.84', '253, 164, 175, 0.32', ['253, 164, 175, 0.28', '244, 63, 94, 0.07', '254, 205, 211, 0.42', '251, 113, 133, 0.18'], '251, 113, 133, 0.22', '253, 164, 175, 0.48', ['#FECDD3', '#F43F5E'], ['#FDA4AF', '#FFE4E6'], ['251, 113, 133, 0.46', '251, 113, 133, 0.22']),
  },
};

const EQUALIZER_BAR_HEIGHTS = [8, 15, 11] as const;
/** Spend since local midnight (the gateway resolves the day from the sent timezone offset). */
const HERO_ANALYTICS_PATH = () => buildUsageAnalyticsRequestPath({ range: 'today', groupBy: 'provider', provider: null, model: null, project: null });
/** One hero read per Host lease across every mounted orb; each publishes through the shared summary store. */
let heroFlight: { id: string; startTs: number; current: () => boolean } | undefined;
const circle = (size: number): ViewStyle => ({ width: size, height: size, borderRadius: size / 2 });
const spring = (property: string, stiffness: number, damping: number, delay?: number): ViewStyle =>
  (reduceMotion() ? {} : { transitionProperty: property, transitionTimingFunction: `spring(${stiffness}, ${damping})`, ...(delay !== undefined ? { transitionDelay: delay } : {}) });

/**
 * Detached bottom-right circular Liquid Glass Usage Tab orb sitting beside the Home TabBar.
 * Acts as an independent 5th root tab (never pushes a subpage), pairing a chromatic 3-bar glyph
 * with today's compact spend since local midnight, spend-temperature interactive iOS 26 UIGlassEffect, and native spring motion.
 */
export function UsageDockBar(props: { active: boolean; selected: boolean; onSelect: () => void }) {
  const hostId = computed(() => usageHostCacheKey(app.connection()));
  const initialSummary = readCachedUsageHeroSummary(untracked(hostId));
  const [orb, setOrb] = createStore({ summary: initialSummary as UsageHeroSummary | null, entered: reduceMotion(), entranceSettled: reduceMotion(), pressed: false, glassReady: false, spendRevealed: Boolean(initialSummary?.hasAnalytics) || reduceMotion() });
  const isVisible = createActive(() => props.active), enterTimer = createTimeout(), settleTimer = createTimeout(), spendTimer = createTimeout(), fetchTimer = createTimeout(), refreshTimer = createTimeout();
  let fetchToken = 0;

  cleanup(subscribeUsageHeroSummary((next) => { if (next.identityKey === untracked(hostId)) setOrb('summary', next); }));

  // Warms the Usage page's durable cache at launch and lets the orb show the last known spend at once.
  effect(() => {
    const id = hostId();
    if (id) void loadUsageInsightsCache(id).then(() => {
      if (readCachedUsageHeroSummary(id)) return;
      // fetchedAt 0 keeps the remembered spend stale, so the next visible pass still revalidates it.
      const remembered = summarizeUsageHero(id, readCachedUsageAnalytics(id, HERO_ANALYTICS_PATH()), 0);
      if (remembered) publishUsageHeroSummary(remembered);
    });
  });

  // Entrance choreography: pop in as HomeReveal opens down to the bottom dock.
  effect(() => {
    const isActive = props.active;
    if (reduceMotion()) { enterTimer.clear(); settleTimer.clear(); setOrb({ entered: true, entranceSettled: true, spendRevealed: true }); }
    else if (isActive && !untracked(orb.entered) && !untracked(enterTimer.active)) enterTimer.schedule(() => { setOrb('entered', true); settleTimer.schedule(() => setOrb('entranceSettled', true), 420); }, 140);
  });

  effect(() => {
    const id = hostId(), visible = isVisible(), online = app.online();
    app.runtimeScope(); epoch();
    const refresh = () => {
      const cached = readCachedUsageHeroSummary(id);
      if (cached !== orb.summary()) setOrb('summary', cached);
      refreshTimer.clear();
      if (!visible || !id) { fetchTimer.clear(); return; }
      const now = Date.now(), midnight = new Date(now).setHours(24, 0, 0, 0);
      const fresh = isUsageHeroSummaryFresh(cached, now);
      const expires = (fresh && cached ? cached.fetchedAt : now) + USAGE_HERO_CACHE_TTL_MS;
      refreshTimer.schedule(refresh, (online ? Math.min(expires, midnight) : midnight) - now);
      if (!online || fresh) { fetchTimer.clear(); return; }
      // Resume churns online/scope/epoch in quick succession; read once the lease has settled.
      fetchTimer.schedule(() => {
        if (untracked(hostId) !== id || !untracked(isVisible) || !app.online() || isUsageHeroSummaryFresh(readCachedUsageHeroSummary(id))) return;
        const op = captureHostOperation();
        if (!op.current()) return;
        // An outstanding request from yesterday must never block today's first read.
        const startTs = new Date().setHours(0, 0, 0, 0);
        if (heroFlight?.id === id && heroFlight.startTs === startTs && heroFlight.current()) return;
        const ticket = ++fetchToken, analyticsPath = HERO_ANALYTICS_PATH(), own = { id, startTs, current: op.current };
        heroFlight = own;
        void op.request(analyticsPath).then((payload) => {
          if (ticket !== fetchToken || !op.current() || untracked(hostId) !== id || !isUsageAnalyticsResponse(payload)) return;
          const next = summarizeUsageHero(id, payload);
          if (!next || next.startTs !== startTs) return;
          writeCachedUsageAnalytics(id, analyticsPath, payload);
          publishUsageHeroSummary(next);
        }, () => { /* Keep fallback tab label when analytics endpoint is unavailable. */ }).finally(() => { if (heroFlight === own) heroFlight = undefined; });
      }, 300);
    };
    untracked(refresh);
  });

  const dark = () => colorScheme() === 'dark';
  void loadUsageCurrencyPreference();
  const visual = computed<OrbVisualPalette>(() => ORB_PALETTES[resolveUsageOrbTone(orb.summary()?.costUsd, Boolean(orb.summary()?.hasAnalytics))][dark() ? 'dark' : 'light']);
  const orbLabel = computed(() => (orb.summary()?.hasAnalytics ? formatInsightsCompactOrbCurrency(orb.summary()!.costUsd, usageDisplayCurrency()) : t('settings.page.usage.title')));

  // Pop the spend label smoothly whenever live spend arrives or crosses to a new formatted value/tier.
  let lastAnimatedLabel = untracked(orbLabel);
  effect(() => {
    const label = orbLabel(), hasAnalytics = Boolean(orb.summary()?.hasAnalytics);
    if (label === lastAnimatedLabel) return;
    lastAnimatedLabel = label;
    if (!hasAnalytics || reduceMotion()) { setOrb('spendRevealed', true); return; }
    setOrb('spendRevealed', false); spendTimer.schedule(() => setOrb('spendRevealed', true), 32);
  });

  const isIos = platform.os === 'ios', orbSize = isIos ? 62 : androidFloatingTabBar.height, activeDiscSize = orbSize - (isIos ? 8 : androidFloatingTabBar.padding * 2);
  const barHeights = isIos ? EQUALIZER_BAR_HEIGHTS : androidFloatingTabBar.orbBarHeights, hasIos26Glass = isIos && Number.parseInt(platform.version, 10) >= 26;

  const containerStyle = (): ViewStyle => {
    const v = visual(), nativeGlass = hasIos26Glass && orb.glassReady();
    // When native interactive UIGlassEffect owns the orb, let UIKit drive press gel-stretch/shimmer natively.
    const scale = nativeGlass ? (props.selected ? 1.03 : 1) : (orb.pressed() ? 0.90 : props.selected ? 1.04 : 1);
    const surface: ViewStyle = platform.os === 'android' ? { ...androidFloatingSurface(), borderColor: v.androidBorder }
      : nativeGlass ? { backgroundColor: 'transparent' }
        : hasIos26Glass ? { glassEffect: 'regular' as const, glassTintColor: props.selected ? v.selectedGlassTint : v.glassTint, borderCurve: 'continuous' as const }
          : { backgroundColor: v.fallbackBg, borderWidth: 0.5, borderColor: v.fallbackBorder, borderCurve: 'continuous' as const, backdropFilter: 'blur(24px) saturate(190%)', boxShadow: dark() ? '0 10px 26px -6px rgba(0, 0, 0, 0.55)' : '0 8px 24px -6px rgba(0, 0, 0, 0.12)' };
    return { ...circle(orbSize), transform: [{ scale }], ...spring('transform', 420, 22), ...surface };
  };

  return <View style={{ opacity: orb.entered() ? 1 : 0, transform: orb.entered() ? [{ translateY: 0 }, { scale: 1 }] : [{ translateY: 24 }, { scale: 0.56 }], ...spring('opacity, transform', 290, 20) }}>
    <View style={{ width: orbSize, height: orbSize, position: 'relative' }}>
      <If when={hasIos26Glass}><NativeUsageOrbGlass class="absolute inset-0" tint={props.selected ? visual().selectedGlassTintTuple : visual().glassTintTuple} onReady={() => setOrb('glassReady', true)} /></If>
      <Button testID="home-usage-dock" role="tab" selected={props.selected} accessibilityState={{ selected: props.selected }}
        class="items-center justify-center shrink-0 relative" style={containerStyle()} focusVisibleStyle={{ outlineColor: token('ring'), outlineWidth: 2 }}
        accessibilityLabel={t('usageInsights.title')} accessibilityHint={t('usageInsights.entry.description')}
        onPressDown={() => setOrb('pressed', true)} onPressUp={() => setOrb('pressed', false)} onPress={props.onSelect}>
        <View accessible={false} style={{ position: 'absolute', left: 0, top: 0, ...circle(orbSize), backgroundImage: props.selected ? visual().selectedSheen : visual().sheen, pointerEvents: 'none' }} />
        <View accessible={false} style={{ position: 'absolute', ...circle(activeDiscSize), pointerEvents: 'none', borderWidth: 0.75, borderColor: visual().selectedDiscBorder, backgroundColor: platform.os === 'android' ? visual().androidSelectedBg : visual().selectedDiscBg, opacity: props.selected ? 1 : 0, transform: [{ scale: props.selected ? 1 : 0.72 }], ...spring('opacity, transform', 360, 24), ...(platform.os === 'android' ? {} : { boxShadow: dark() ? 'inset 0 0.75px 0 rgba(255, 255, 255, 0.28)' : 'inset 0 1px 0 rgba(255, 255, 255, 0.92), 0 2px 10px rgba(0, 0, 0, 0.06)' }) }} />
        <View accessible={false} class="items-center justify-center" style={{ gap: isIos ? 3 : 2, maxWidth: orbSize - 8 }}>
          <View accessible={false} class="flex-row items-end justify-center" style={{ height: isIos ? 16 : androidFloatingTabBar.orbBarTrackHeight, gap: isIos ? 2.5 : androidFloatingTabBar.orbBarGap }}>
            {barHeights.map((height, index) => (
              <View accessible={false} style={{ width: isIos ? 3.5 : androidFloatingTabBar.orbBarWidth, height, borderRadius: isIos ? 2 : 1.5, backgroundImage: `linear-gradient(180deg, ${visual().barTop}, ${visual().barBottom})`, opacity: orb.entered() ? 1 : 0, transformOrigin: '50% 100%', transform: [{ scaleY: !orb.entered() ? 0.2 : orb.pressed() ? 0.88 : props.selected ? 1.07 : 1 }], ...spring('opacity, transform', 350, 18, orb.entranceSettled() ? 0 : index * 55) }} />
            ))}
          </View>
          <View accessible={false} style={{ opacity: orb.spendRevealed() ? 1 : 0.3, transform: orb.spendRevealed() ? [{ translateY: 0 }, { scale: 1 }] : [{ translateY: 4 }, { scale: 0.84 }], ...spring('opacity, transform', 340, 22) }}>
            <Text testID="home-usage-dock-spend" style={{ fontSize: isIos ? 10.5 : androidFloatingTabBar.orbLabelSize, fontWeight: '700', lineHeight: isIos ? 13 : androidFloatingTabBar.orbLabelLineHeight, letterSpacing: -0.2, color: props.selected ? visual().selectedInk : visual().ink, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>{orbLabel()}</Text>
          </View>
        </View>
      </Button>
    </View>
  </View>;
}
