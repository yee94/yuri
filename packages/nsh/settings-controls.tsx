import { cleanup, context, effect, Image, lifecycle, platform, reduceMotion, safeArea, Scroll, signal, Text, untracked, View, type JSX, type ScrollEvent, type ScrollRef, type TextStyle, type ViewStyle } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { hasMacGlass, androidGlassFinish } from './glass-surface';
import { AlertDialog, Button, Editor, Input, type EditorRef, type EditorDiagnostic, type InputProps, type SelectItem } from 'nsh/base';
import { createInterval, createPullToRefresh, createScopeLane, createStore, createTimeout, createToastSignal, queryClient, type QueryKey } from './kit';
export { createInterval, createStore, createTimeout };
import { NativeSelect as Select, type NativeSelectProps } from './native-select';
import { t } from './i18n';
import { app, captureHostOperation, captureHostRequest, epoch } from './state';
import { createSettingsTransaction } from './settings-protocol';
import { nativeAppearance, nativeChatTextStyle, nativeDensity } from './appearance';
import { Icon } from './Icon';
import { NativeToast } from './error-notice';
import { navigationIconActionClass } from './navigation-actions';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassDividerColor,
  desktopGlassSegmentThumbStyle,
  desktopGlassSegmentTrackStyle,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopPalette,
  type DesktopButtonSize,
  type DesktopButtonVariant,
} from './desktop-theme';
import type { Theme } from '../ui/src/types/theme';

const isDesktop = () => platform?.desktop === true;
const settingsCompactPane = typeof context === 'function' ? context<boolean>(false) : null;

export type SettingsWideSurfaceConfig = {
  /** True when rendered inside a tablet/iPad split-pane Settings workspace. */
  active: boolean;
  /** Optional reactive horizontal padding for the current scroll pane (centers single-column content). */
  contentPaddingHorizontal?: () => number;
};

const settingsWideSurfaceContext = typeof context === 'function' ? context<SettingsWideSurfaceConfig | null>(null) : null;

/** True when rendering inside the wide (iPad / tablet) PC-style split Settings workspace. */
export const settingsWideSurface = (): boolean => !isDesktop() && settingsWideSurfaceContext?.()?.active === true;

/** Opts a wide-screen mobile Settings subtree into compact PC-style information density and column centering. */
export function SettingsWideSurfaceProvider(props: SettingsWideSurfaceConfig & { children?: JSX.Element }): JSX.Element {
  if (!settingsWideSurfaceContext) return (props.children ?? null) as JSX.Element;
  const Provider = settingsWideSurfaceContext.Provider;
  return (
    <Provider
      value={{
        get active() { return props.active; },
        get contentPaddingHorizontal() { return props.contentPaddingHorizontal; },
      }}
    >
      {props.children}
    </Provider>
  );
}

export function SettingsCompactPaneProvider(props: { value: boolean; children?: JSX.Element }): JSX.Element {
  return settingsCompactPane
    ? settingsCompactPane.Provider(props)
    : (props.children ?? null) as JSX.Element;
}

/** Compact PC-grade row & control geometry used inside iPad / tablet wide Settings. */
const WIDE_SETTINGS_DENSITY = {
  group: { gap: 5 },
  groupCaption: { paddingHorizontal: 6 },
  groupMaterial: { borderRadius: 14, borderWidth: 0.5 },
  actionHeader: { gap: 8, paddingVertical: 6 },
  actionCluster: { gap: 6, maxWidth: '70%' as const },
  row: { minHeight: 38, paddingHorizontal: 14, paddingVertical: 7, gap: 6 },
  rowColumns: { gap: 12 },
  rowCopy: { gap: 2 },
  rowValue: { gap: 6 },
  rowValueLimit: 340,
  dividerInset: 14,
  control: { minHeight: 32, paddingHorizontal: 8, borderRadius: 8, gap: 6 },
  multiline: { minHeight: 120, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 10 },
  switchTrack: { padding: 2, gap: 2, borderRadius: 9 },
  switchOption: { minWidth: 42, minHeight: 28, paddingHorizontal: 10, borderRadius: 7 },
} as const;

export const settingsRowGeometry = () => (settingsWideSurface() ? WIDE_SETTINGS_DENSITY.row : nativeDensity().settings.row);
export const settingsRowColumnsGeometry = () => (settingsWideSurface() ? WIDE_SETTINGS_DENSITY.rowColumns : nativeDensity().settings.rowColumns);

// Fixed iOS gray fill shared with the segmented track; the themed card color can equal `secondary`.
const settingsActionFill = 'bg-[rgb(120_120_128)]/14 dark:bg-[rgb(118_118_128)]/28 active:opacity-70';
export const settingsAction = isDesktop()
  ? 'self-start h-7 px-3 rounded-lg bg-secondary hover:bg-accent text-xs font-medium disabled:opacity-40 items-center justify-center'
  : `min-h-10 px-4 py-2 rounded-full ${settingsActionFill} disabled:opacity-40 items-center justify-center`;
export const settingsActionCompact = isDesktop()
  ? 'self-start h-7 px-2.5 rounded-lg bg-secondary hover:bg-accent text-xs font-medium disabled:opacity-40 items-center justify-center'
  : `min-h-9 px-3.5 py-1.5 rounded-full ${settingsActionFill} disabled:opacity-40 items-center justify-center`;

type IconName = Parameters<typeof Icon>[0]['name'];
const isSpinning = (active?: boolean) => active !== false && (typeof lifecycle === 'function' ? lifecycle() === 'active' : true) && !reduceMotion();

export function SettingsSpinner(props: { active?: boolean; size?: number; color?: string; icon?: IconName; class?: string }) {
  const size = () => props.size ?? 18;
  return <View class={`${isSpinning(props.active) ? 'animate-spin' : ''}${props.class ? ` ${props.class}` : ''}` || undefined} style={{ width: size(), height: size() }}>
    <Icon name={props.icon ?? 'loader-4'} size={size()} color={props.color} />
  </View>;
}

export function SettingsActionButton(props: { label: string; onPress: () => void; disabled?: boolean; compact?: boolean; desktopLarge?: boolean; desktopPrimary?: boolean | 'contrast'; destructive?: boolean; icon?: IconName; spinning?: boolean; active?: boolean; testID?: string; accessibilityLabel?: string }) {
  if (isDesktop()) {
    const p = () => desktopPalette();
    const variant = (): DesktopButtonVariant => props.destructive ? 'destructive' : props.desktopPrimary ? 'solid' : 'secondary';
    const size = (): DesktopButtonSize => (props.compact ? 'sm' : 'md');
    const iconSize = () => props.desktopLarge ? 18 : 13;
    const contrast = () => !props.destructive && props.desktopPrimary === 'contrast';
    const fg = () => (props.destructive ? p().error : contrast() ? p().background : p().foreground);
    return (
      <Button
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        disabled={props.disabled}
        onPress={props.onPress}
        style={{
          ...desktopButtonStyle(variant(), size()),
          ...(props.desktopLarge ? { height: 38, paddingHorizontal: 18, borderRadius: 10, gap: 8 } : {}),
          ...(contrast() ? { backgroundColor: p().foreground, borderRadius: 15, paddingHorizontal: 16 } : {}),
          flexShrink: 0,
          opacity: props.disabled ? (contrast() ? 0.55 : 0.4) : 1,
        }}
        hoverStyle={props.disabled ? undefined : contrast() ? { opacity: 0.88 } : desktopButtonHoverStyle(variant())}
        activeStyle={props.disabled ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
      >
        <If when={props.spinning}><SettingsSpinner active={props.active} size={iconSize()} color={fg()} /></If>
        <If when={!props.spinning && !!props.icon}><Icon name={props.icon!} size={iconSize()} color={fg()} /></If>
        <Text style={{ fontSize: props.desktopLarge ? 14 : 12, fontWeight: '500', color: fg(), numberOfLines: 1, textOverflow: 'ellipsis' }}>{props.label}</Text>
      </Button>
    );
  }
  if (settingsWideSurface()) {
    const dark = () => readDark();
    const fill = () => props.destructive
      ? (dark() ? 'rgba(255, 69, 58, 0.16)' : 'rgba(255, 59, 48, 0.10)')
      : (dark() ? 'rgba(118, 118, 128, 0.26)' : 'rgba(120, 120, 128, 0.13)');
    const fg = () => (props.destructive ? settingsPalette().badgeDot : settingsPalette().label);
    return (
      <Button
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        disabled={props.disabled}
        onPress={props.onPress}
        class="self-start shrink-0 flex-row items-center justify-center active:opacity-70 disabled:opacity-40"
        style={{
          minHeight: props.compact ? 30 : 32,
          paddingHorizontal: props.compact ? 10 : 12,
          borderRadius: 8,
          gap: 5,
          backgroundColor: fill(),
        }}
      >
        <If when={props.spinning}><SettingsSpinner active={props.active} size={13} color={fg()} /></If>
        <If when={!props.spinning && !!props.icon}><Icon name={props.icon!} size={14} color={fg()} /></If>
        <Text style={{ fontSize: 12.5, fontWeight: '500', lineHeight: 16, color: fg(), numberOfLines: 1, textOverflow: 'ellipsis' }}>{props.label}</Text>
      </Button>
    );
  }
  return <Button testID={props.testID} accessibilityLabel={props.accessibilityLabel} disabled={props.disabled} onPress={props.onPress}
    class={`shrink-0 ${props.compact ? settingsActionCompact : settingsAction}${props.icon || props.spinning ? ' flex-row gap-1.5' : ''}`}>
    <If when={props.spinning}><SettingsSpinner active={props.active} size={14} /></If>
    <If when={!props.spinning && !!props.icon}><Icon name={props.icon!} size={16} /></If>
    <Text class={`text-sm font-medium ${props.destructive ? 'text-destructive' : 'text-foreground'}`} style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}>{props.label}</Text>
  </Button>;
}

export function SettingsConfirmButton(props: { label: string; onPress: () => void; disabled?: boolean; testID?: string; icon?: 'check' | 'refresh'; inNavigationBar?: boolean; status?: 'saving' | 'saved'; active?: boolean }) {
  if (isDesktop()) {
    const p = () => desktopPalette();
    const labelText = () => props.status === 'saving' ? t('filesView.editor.saving') : props.status === 'saved' ? t('filesView.editor.saved') : props.label;
    const isDisabled = () => props.disabled || props.status === 'saving';
    const isSaved = () => props.status === 'saved';
    const button = () => (
      <Button
        testID={props.testID}
        accessibilityLabel={labelText()}
        disabled={isDisabled()}
        onPress={props.onPress}
        style={{
          ...desktopButtonStyle('solid', 'sm'),
          paddingHorizontal: 11,
          ...(isSaved()
            ? {
                backgroundColor: desktopColorWithAlpha(p().success, p().dark ? 0.18 : 0.13),
                borderWidth: 0.5,
                borderColor: desktopColorWithAlpha(p().success, p().dark ? 0.36 : 0.28),
              }
            : {}),
          opacity: props.status ? 1 : isDisabled() ? 0.42 : 1,
        }}
        hoverStyle={isDisabled() || isSaved() ? undefined : desktopButtonHoverStyle('solid')}
        activeStyle={isDisabled() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
      >
        <If when={props.status === 'saving'} else={<Icon name={isSaved() ? 'check' : props.icon ?? 'check'} size={13} color={isSaved() ? p().success : p().foreground} />}>
          <SettingsSpinner active={props.active} size={13} color={p().foreground} />
        </If>
        <Text style={{ fontSize: 12, fontWeight: '500', color: isSaved() ? p().success : p().foreground }}>
          {labelText()}
        </Text>
      </Button>
    );
    if (props.inNavigationBar) return <If when={!props.disabled || !!props.status}>{button()}</If>;
    return button();
  }
  if (settingsWideSurface()) {
    const dark = () => readDark();
    const p = () => settingsPalette(dark());
    const labelText = () => props.status === 'saving' ? t('filesView.editor.saving') : props.status === 'saved' ? t('filesView.editor.saved') : props.label;
    const isDisabled = () => props.disabled || props.status === 'saving';
    const isSaved = () => props.status === 'saved';
    const button = () => (
      <Button
        testID={props.testID}
        accessibilityLabel={labelText()}
        disabled={isDisabled()}
        onPress={props.onPress}
        class="shrink-0 flex-row items-center justify-center active:opacity-75"
        style={{
          height: 30,
          paddingHorizontal: 11,
          borderRadius: 8,
          gap: 5,
          borderWidth: 0.5,
          borderColor: isSaved()
            ? (dark() ? 'rgba(48, 209, 88, 0.38)' : 'rgba(30, 142, 62, 0.28)')
            : p().cardBorder,
          backgroundColor: isSaved()
            ? p().onlineBg
            : (dark() ? 'rgba(255, 255, 255, 0.13)' : 'rgba(15, 23, 42, 0.085)'),
          opacity: props.status ? 1 : isDisabled() ? 0.42 : 1,
        }}
      >
        <If when={props.status === 'saving'} else={<Icon name={isSaved() ? 'check' : props.icon ?? 'check'} size={13} color={isSaved() ? p().onlineText : p().label} />}>
          <SettingsSpinner active={props.active} size={13} color={p().label} />
        </If>
        <Text style={{ fontSize: 12.5, fontWeight: '500', lineHeight: 16, color: isSaved() ? p().onlineText : p().label }}>
          {labelText()}
        </Text>
      </Button>
    );
    if (props.inNavigationBar) return <If when={!props.disabled || !!props.status}>{button()}</If>;
    return button();
  }
  // In-page saves match the navigation bar's round Liquid Glass button on iOS 26; the bar supplies its own glass.
  const contentGlass = () => !props.inNavigationBar && platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  return <Button testID={props.testID} accessibilityLabel={props.status === 'saving' ? t('filesView.editor.saving') : props.status === 'saved' ? t('filesView.editor.saved') : props.label}
    disabled={props.disabled || props.status === 'saving'} onPress={props.onPress}
    style={{ ...(contentGlass() ? { glassEffect: 'regular' as const } : {}), ...(props.status ? { opacity: 1 } : {}) }}
    class={contentGlass() ? 'size-10 shrink-0 items-center justify-center rounded-full p-0 disabled:opacity-40' : navigationIconActionClass(props.inNavigationBar ? 'navigation' : 'sheet')}>
    <If when={props.status === 'saving'} else={<Icon name={props.status === 'saved' ? 'check' : props.icon ?? 'check'} size={20} color={props.status === 'saved' ? token('success') : undefined} />}><SettingsSpinner active={props.active} size={20} /></If>
  </Button>;
}

export function SettingsEditorSheetHeader(props: { title: string; onClose: () => void; closeDisabled?: boolean; closeTestID?: string; actions?: JSX.Element }) {
  if (isDesktop()) {
    const p = () => desktopPalette();
    return (
      <View
        class="flex-row items-center justify-between"
        style={{
          height: 44,
          paddingLeft: 18,
          paddingRight: 12,
          gap: 10,
          borderBottomWidth: 0.5,
          borderBottomColor: desktopGlassDividerColor(),
        }}
      >
        <Text class="flex-1 min-w-0 font-semibold" style={{ fontSize: 14, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
          {props.title}
        </Text>
        <View class="flex-row items-center gap-2">
          {props.actions}
          <Button
            testID={props.closeTestID}
            accessibilityLabel={t('mobile.surface.closeAria')}
            disabled={props.closeDisabled}
            onPress={props.onClose}
            style={desktopIconButtonStyle('ghost', 'md')}
            hoverStyle={desktopIconButtonHoverStyle('ghost')}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
          >
            <Icon name="close" size={16} color={p().mutedForeground} />
          </Button>
        </View>
      </View>
    );
  }
  return <View class="flex-row items-center" style={{ paddingHorizontal: nativeDensity().settings.page.paddingHorizontal, minHeight: 48 }}>
    <Button testID={props.closeTestID} accessibilityLabel={t('mobile.surface.closeAria')} disabled={props.closeDisabled} onPress={props.onClose}
      class="size-10 shrink-0 items-center justify-center rounded-full disabled:opacity-40" style={{ backgroundColor: token('secondary') }} activeStyle={{ backgroundColor: token('accent') }}><Icon name="close" size={20} /></Button>
    <Text class="flex-1 min-w-0 text-center font-semibold" style={{ color: token('foreground'), numberOfLines: 1 }}>{props.title}</Text>
    <View class="min-w-10 flex-row justify-end items-center gap-2">{props.actions}</View>
  </View>;
}

export function SettingsSheetLoading(props: { active?: boolean } = {}) {
  return <View testID="settings-sheet-loading" role="progressbar" accessibilityLabel={t('common.loading')} style={{ pointerEvents: 'none' }} class="absolute inset-0 items-center justify-center">
    <SettingsSpinner active={props.active} size={18} color={token('muted-foreground')} />
  </View>;
}

/** Read again after a pull without asking the scroll view to reserve a refresh inset. */
export const settingsPullToRefresh = (refresh: () => void) =>
  isDesktop() ? () => {} : createPullToRefresh(refresh, { active: () => true, threshold: 56 }).onScrollDragEnd;

export type SettingsHeaderRegistration = (render: () => JSX.Element) => () => void;
export type SettingsPalette = {
  canvas: string; card: string; cardBorder: string; androidCardBorder: string; divider: string;
  groupLabel: string; label: string; secondaryLabel: string; value: string; chevron: string; rowHover: string;
  attentionIcon: string; attentionText: string;
  onlineBg: string; onlineText: string; onlineDot: string; offlineBg: string; offlineText: string; offlineDot: string;
  accent: string; badgeDot: string; switchTrack: string; switchThumb: string;
  searchFill: string; androidSearchFill: string; searchBorder: string; inset: string; insetLine: string; accentLine: string;
};
export type SettingsPaletteTokenInput = { background?: string; foreground?: string; card?: string; muted?: string; mutedForeground?: string };

type RGBA = readonly [number, number, number, number];
const parseHex = (color: string | undefined): RGBA | null => {
  if (typeof color !== 'string') return null;
  const s = color.trim();
  if (!/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(s)) return null;
  const raw = s.slice(1), full = raw.length <= 4 ? [...raw].map(c => c + c).join('') : raw;
  return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16), full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1];
};
const toHex = (r: number, g: number, b: number, a = 1) => '#' + [r, g, b, a * 255].map(v => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
const blend = (a: RGBA, b: RGBA, w: number) => toHex(a[0] * (1 - w) + b[0] * w, a[1] * (1 - w) + b[1] * w, a[2] * (1 - w) + b[2] * w, 1);
const opaqueHex = (color: string | undefined, fb: string) => { const [r, g, b] = parseHex(color) ?? parseHex(fb) ?? [128, 128, 128, 1]; return toHex(r, g, b, 1); };
const compositeOver = (fgC: string | undefined, bgC: string, fb: string) => {
  const fg = parseHex(fgC) ?? parseHex(fb) ?? [128, 128, 128, 1];
  return fg[3] >= 0.999 ? toHex(fg[0], fg[1], fg[2], 1) : blend(parseHex(bgC) ?? [0, 0, 0, 1], fg, fg[3]);
};
const withAlpha = (c: string, alpha: number) => { const [r, g, b, a] = parseHex(c) ?? [128, 128, 128, 1]; return toHex(r, g, b, Math.max(0, Math.min(1, a * alpha))); };
const mixOpaque = (base: string, mix: string, w: number) => blend(parseHex(base) ?? [0, 0, 0, 1], parseHex(mix) ?? [255, 255, 255, 1], Math.max(0, Math.min(1, w)));
const luma = (c: string) => { const [r, g, b] = parseHex(c) ?? [128, 128, 128, 1]; return 0.2126 * r + 0.7152 * g + 0.0722 * b; };

function deriveCardColor(canvas: string, candidates: readonly (string | undefined)[], foreground: string, dark: boolean): string {
  const bg = luma(canvas), valid = candidates.map(c => parseHex(c) ? compositeOver(c, canvas, canvas) : null).filter((c): c is string => !!c);
  if (dark) {
    const pick = valid.map(color => ({ color, delta: luma(color) - bg })).filter(e => e.delta >= 6).sort((a, b) => Math.abs(a.delta - 16) - Math.abs(b.delta - 16))[0];
    if (pick) return pick.delta > 30 ? mixOpaque(canvas, pick.color, 22 / pick.delta) : pick.delta < 10 ? mixOpaque(pick.color, foreground, 0.035) : pick.color;
    return mixOpaque(valid[0] && luma(valid[0]) >= bg ? valid[0] : canvas, foreground, 0.065);
  }
  if (bg >= 246) {
    const pick = valid.map(color => ({ color, delta: bg - luma(color) })).filter(e => e.delta >= 5).sort((a, b) => Math.abs(a.delta - 11) - Math.abs(b.delta - 11))[0];
    return pick ? (pick.delta > 22 ? mixOpaque(canvas, pick.color, 14 / pick.delta) : pick.color) : mixOpaque(canvas, foreground, 0.045);
  }
  return valid[0] && luma(valid[0]) - bg >= 5 ? valid[0] : mixOpaque(canvas, '#ffffff', Math.min(0.68, Math.max(0.45, 255 - bg > 20 ? 0.58 : 0.68)));
}

/** Resolves Settings surfaces from the active Yuri theme and keeps the inset-grouped controls' colors. */
export function resolveSettingsPalette(input: { dark: boolean; theme?: Theme | null; tokens?: SettingsPaletteTokenInput }): SettingsPalette {
  const { dark, theme, tokens = {} } = input, s = theme?.colors.surface, p = (d: string, l: string) => dark ? d : l;
  const canvas = opaqueHex(s?.background ?? tokens.background, p('#121212', '#f8f8f8'));
  const rawFg = s?.elevatedForeground ?? s?.foreground ?? tokens.foreground;
  const card = deriveCardColor(canvas, [s?.elevated ?? tokens.card, s?.subtle, s?.muted ?? tokens.muted], opaqueHex(rawFg, p('#f1ece8', '#212121')), dark);
  const label = compositeOver(rawFg, card, p('#f1ece8', '#212121'));
  let muted = compositeOver(s?.mutedForeground ?? tokens.mutedForeground, card, p('#98989d', '#6e6e73'));
  if (Math.abs(luma(muted) - luma(card)) < 52) muted = mixOpaque(muted, label, 0.35);
  const offlineText = p('#FF9F0A', '#B25E00');
  const attentionIcon = mixOpaque(offlineText, label, dark ? 0.32 : 0.16);
  return {
    canvas, card, label, groupLabel: muted, secondaryLabel: muted, value: muted,
    attentionIcon, attentionText: mixOpaque(attentionIcon, label, dark ? 0.55 : 0.45),
    cardBorder: withAlpha(label, dark ? 0.09 : 0.07), androidCardBorder: withAlpha(label, dark ? 0.1 : 0.09),
    divider: withAlpha(label, 0.1), chevron: withAlpha(muted, dark ? 0.58 : 0.52),
    rowHover: p('rgba(255, 255, 255, 0.04)', 'rgba(0, 0, 0, 0.025)'),
    onlineBg: p('rgba(48, 209, 88, 0.16)', 'rgba(52, 199, 89, 0.13)'), onlineText: p('#30D158', '#1E8E3E'), onlineDot: '#30D158',
    offlineBg: p('rgba(255, 159, 10, 0.18)', 'rgba(255, 149, 0, 0.14)'), offlineText, offlineDot: p('#FF9F0A', '#FF9500'),
    accent: p('#0A84FF', '#007AFF'), badgeDot: p('#FF453A', '#FF3B30'),
    switchTrack: p('rgba(0, 0, 0, 0.34)', 'rgba(120, 120, 128, 0.14)'), switchThumb: p('rgba(255, 255, 255, 0.18)', '#FFFFFF'),
    searchFill: p('rgba(44, 44, 46, 0.80)', 'rgba(255, 255, 255, 0.78)'), androidSearchFill: p('#1C1C1E', '#FFFFFF'),
    searchBorder: p('rgba(255, 255, 255, 0.10)', 'rgba(60, 60, 67, 0.10)'), inset: p('rgba(118, 118, 128, 0.20)', 'rgba(120, 120, 128, 0.08)'),
    insetLine: p('rgba(235, 235, 245, 0.22)', 'rgba(60, 60, 67, 0.20)'), accentLine: p('rgba(10, 132, 255, 0.55)', 'rgba(0, 122, 255, 0.42)'),
  };
}

const readToken = (name: string): string | undefined => { try { const v = token(name as Parameters<typeof token>[0]); return typeof v === 'string' && v.trim() ? v : undefined; } catch { return undefined; } };
const readDark = (): boolean => { try { return (nativeAppearance?.desktop?.()?.scheme() ?? colorScheme()) === 'dark'; } catch { return false; } };

export function settingsPalette(dark = readDark()): SettingsPalette {
  const webTheme = nativeAppearance?.current?.()?.webTheme?.[dark ? 'dark' : 'light'];
  // Use live semantic tokens only when the requested scheme matches the active colorScheme;
  // otherwise resolve directly from the requested variant's theme or fallback defaults.
  const tokens = dark === readDark() && !nativeAppearance?.desktop ? { background: readToken('background'), foreground: readToken('foreground'), card: readToken('card'), muted: readToken('muted'), mutedForeground: readToken('muted-foreground') } : undefined;
  return resolveSettingsPalette({ dark, theme: webTheme, tokens });
}

export const settingsCanvasStyle = (dark = readDark()): ViewStyle =>
  isDesktop() ? { backgroundColor: 'transparent' } : { backgroundColor: settingsPalette(dark).canvas };

export function settingsCardStyle(radius?: number): ViewStyle {
  const dark = readDark(), palette = settingsPalette(dark), { groupMaterial } = nativeDensity().settings;
  if (isDesktop()) {
    return {
      borderRadius: radius ?? groupMaterial.borderRadius,
      borderWidth: 0.5,
      backgroundColor: dark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(255, 255, 255, 0.72)',
      borderColor: dark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.075)',
      ...(platform.os === 'android'
        ? {}
        : {
            ...(platform.os === 'macos' ? { borderCurve: 'continuous' as const } : {}),
            boxShadow: dark
              ? 'inset 0 0.5px 0 rgba(255, 255, 255, 0.06)'
              : '0 1px 2px rgba(15, 23, 42, 0.03)',
          }),
    };
  }
  const wide = settingsWideSurface();
  return {
    borderRadius: radius ?? (wide ? WIDE_SETTINGS_DENSITY.groupMaterial.borderRadius : groupMaterial.borderRadius),
    borderWidth: groupMaterial.borderWidth, backgroundColor: palette.card,
    borderColor: platform.os === 'android' ? palette.androidCardBorder : palette.cardBorder,
    ...(platform.os === 'android' ? {} : { borderCurve: 'continuous' as const, boxShadow: dark ? 'inset 0 0.5px 0 rgba(255, 255, 255, 0.07)' : '0 1px 2px rgba(0, 0, 0, 0.028)' }),
  };
}

export function settingsSearchSurfaceStyle(focused: boolean): ViewStyle {
  const dark = readDark(), palette = settingsPalette(dark);
  if (settingsWideSurface()) {
    return {
      height: 34, borderRadius: 10, paddingHorizontal: 10, gap: 6, borderWidth: 0.5,
      backgroundColor: dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(15, 23, 42, 0.05)',
      borderColor: palette.searchBorder,
      ...(platform.os === 'android' ? {} : { borderCurve: 'continuous' as const }),
      ...(focused ? { outlineColor: token('ring'), outlineWidth: 1.5 } : {}),
    };
  }
  return {
    height: 44, borderRadius: 22, paddingHorizontal: 14, gap: 8, borderWidth: 0.5,
    backgroundColor: platform.os === 'android' ? palette.androidSearchFill : palette.searchFill, borderColor: palette.searchBorder,
    ...(platform.os === 'android' ? androidGlassFinish() : { borderCurve: 'continuous' as const, ...(platform.os === 'macos' && !hasMacGlass() ? {} : { backdropFilter: 'blur(20px) saturate(180%)' }),
      boxShadow: dark ? 'inset 0 1px 0 rgba(255, 255, 255, 0.14)' : 'inset 0 1px 0 rgba(255, 255, 255, 0.92), 0 4px 14px -4px rgba(0, 0, 0, 0.06)' }),
    ...(focused ? { outlineColor: token('ring'), outlineWidth: 2 } : {}),
  };
}

/** iOS 26 gradient squircle tile palette for every Settings destination. */
export const SETTINGS_ICON_TONES: Readonly<Record<string, readonly [string, string]>> = {
  swarm: ['#0EA5E9', '#2563EB'], general: ['#6366F1', '#4F46E5'], 'global-config': ['#0EA5E9', '#0284C7'], opencode: ['#0EA5E9', '#0284C7'],
  'usage-insights': ['#34C759', '#1FA849'], appearance: ['#6366F1', '#4F46E5'], chat: ['#38BDF8', '#0284C7'],
  notifications: ['#FF5E57', '#FF3B30'], sessions: ['#2DD4BF', '#0D9488'], 'archived-sessions': ['#94A3B8', '#64748B'], 'summary-ai': ['#A855F7', '#7E22CE'], memory: ['#14B8A6', '#0D9488'],
  projects: ['#3B82F6', '#1D4ED8'], git: ['#FB923C', '#EA580C'], providers: ['#06B6D4', '#0284C7'], agents: ['#8B5CF6', '#6D28D9'],
  assistants: ['#60A5FA', '#2563EB'], behavior: ['#F43F5E', '#E11D48'], commands: ['#475569', '#1E293B'], mcp: ['#10B981', '#059669'],
  plugins: ['#F59E0B', '#D97706'], 'magic-prompts': ['#EC4899', '#BE185D'], 'skills.installed': ['#EAB308', '#CA8A04'], usage: ['#22C55E', '#15803D'],
  voice: ['#F43F5E', '#DC2626'], about: ['#64748B', '#475569'],
};

export function SettingsIconTile(props: { icon: IconName; gradient: readonly [string, string]; size?: number; iconSize?: number; radius?: number; statusDotColor?: string }) {
  const dark = () => readDark();
  const tileStyle = (): ViewStyle => ({
    width: props.size ?? 30, height: props.size ?? 30, borderRadius: props.radius ?? 8.5,
    backgroundColor: props.gradient[1], backgroundImage: `linear-gradient(180deg, ${props.gradient[0]} 0%, ${props.gradient[1]} 100%)`,
    ...(platform.os === 'android' ? {} : { borderCurve: 'continuous' as const, boxShadow: dark() ? 'inset 0 0.75px 0.5px rgba(255, 255, 255, 0.34), 0 1px 2px rgba(0, 0, 0, 0.35)' : 'inset 0 0.75px 0.5px rgba(255, 255, 255, 0.45), 0 1px 2px rgba(0, 0, 0, 0.10)' }),
  });
  return <View accessible={false} class="shrink-0 items-center justify-center relative" style={tileStyle()}>
    <Icon name={props.icon} size={props.iconSize ?? 16} color="#FFFFFF" strokeWidth={2.05} />
    <If when={!!props.statusDotColor}>{() => <View accessible={false} style={{ position: 'absolute', right: -2, bottom: -2, width: 14, height: 14, borderRadius: 7, backgroundColor: props.statusDotColor, borderWidth: 2.5, borderColor: settingsPalette(dark()).card }} />}</If>
  </View>;
}

const isSvgPluginImage = (src: string) =>
  /^data:image\/svg\+xml[;,]/i.test(src) || /^https:\/\/[^?#]+\.svg(?:[?#]|$)/i.test(src);

/** Plugin artwork matching Web PluginIcon: transparent for package artwork (SVG tinted to foreground), quiet neutral placeholder on fallback. */
export function SettingsPluginIcon(props: { icon: IconName; imageSource?: string; size?: number; statusDotColor?: string }) {
  const dark = () => readDark();
  const failedImage = signal<string | undefined>(undefined);
  const image = () => props.imageSource && props.imageSource !== failedImage() ? props.imageSource : undefined;
  const size = () => props.size ?? (isDesktop() ? 20 : 28);
  const radius = () => Math.round(size() * 0.3);
  const dotSize = () => (size() >= 28 ? 9 : 7);
  const palette = () => settingsPalette(dark());
  const containerStyle = (): ViewStyle => ({
    width: size(), height: size(), borderRadius: radius(),
    ...(image() ? {} : { backgroundColor: withAlpha(palette().label, dark() ? 0.08 : 0.06) }),
    ...(platform.os === 'android' ? {} : { borderCurve: 'continuous' as const }),
  });
  return <View accessible={false} class="shrink-0 items-center justify-center relative" style={containerStyle()}>
    <Each of={image() ? [image()!] : []} key={src => src}>
      {src => <Image src={src()} accessible={false} fadeDuration={0} onError={() => failedImage.set(src())}
        style={{ width: size(), height: size(), borderRadius: radius(), objectFit: 'contain', ...(isSvgPluginImage(src()) ? { tintColor: palette().label } : {}) }} />}
    </Each>
    <If when={!image()}><Icon name={props.icon} size={Math.round(size() * 0.6)} color={palette().secondaryLabel} strokeWidth={1.8} /></If>
    <If when={!!props.statusDotColor}>{() => <View accessible={false} style={{ position: 'absolute', right: -2, bottom: -2, width: dotSize(), height: dotSize(), borderRadius: dotSize() / 2, backgroundColor: props.statusDotColor, borderWidth: 1.5, borderColor: palette().card }} />}</If>
  </View>;
}

export function createSettingsHeader() {
  const actions = signal<(() => JSX.Element) | null>(null);
  const register: SettingsHeaderRegistration = render => { actions.set(render); return () => { if (untracked(actions) === render) actions.set(null); }; };
  return { register, render: () => actions()?.(), canvasStyle: () => settingsCanvasStyle(), fadeColor: () => settingsPalette().canvas };
}

export function SettingsPageActions(props: { register?: SettingsHeaderRegistration; children: JSX.Element }) {
  if (!props.register) return <SettingsActionHeader actions={props.children} />;
  cleanup(props.register(() => props.children));
  return <></>;
}

/** Circular Liquid Glass icon action button for desktop Settings headers; delegates to native navigation bar glass on mobile. */
export function SettingsHeaderIconButton(props: {
  testID?: string;
  accessibilityLabel: string;
  disabled?: boolean;
  active?: boolean;
  placement?: 'navigation' | 'group' | 'sheet';
  onPress: () => void;
  children: JSX.Element;
}) {
  if (isDesktop()) {
    return (
      <Button
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        disabled={props.disabled}
        onPress={props.onPress}
        style={{
          ...desktopIconButtonStyle('glass', 'md', { active: props.active }),
          opacity: props.disabled ? 0.4 : 1,
        }}
        hoverStyle={props.disabled ? undefined : desktopIconButtonHoverStyle('glass', { active: props.active })}
        activeStyle={props.disabled ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
      >
        {props.children}
      </Button>
    );
  }
  if (settingsWideSurface()) {
    const dark = () => readDark();
    return (
      <Button
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        disabled={props.disabled}
        onPress={props.onPress}
        class="shrink-0 items-center justify-center active:opacity-70 disabled:opacity-40"
        style={{
          width: 30,
          height: 30,
          borderRadius: 8,
          backgroundColor: props.active
            ? (dark() ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.09)')
            : (dark() ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.045)'),
        }}
      >
        {props.children}
      </Button>
    );
  }
  return (
    <Button
      testID={props.testID}
      class={navigationIconActionClass(props.placement ?? 'navigation')}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      onPress={props.onPress}
    >
      {props.children}
    </Button>
  );
}

export function settingsPageContent(bottomInset = 0) {
  const page = nativeDensity().settings.page;
  if (isDesktop()) {
    if (settingsCompactPane?.() === true) {
      return {
        ...page,
        paddingHorizontal: 12,
        paddingTop: 12,
        paddingBottom: 20 + bottomInset,
        gap: 10,
      };
    }
    return {
      ...page,
      paddingHorizontal: 32,
      paddingTop: page.paddingTop + 18,
      paddingBottom: page.paddingBottom + bottomInset,
    };
  }
  const safeBottom = typeof safeArea === 'function' ? safeArea().bottom : 0;
  if (settingsWideSurface()) {
    if (settingsCompactPane?.() === true) {
      return {
        ...page,
        paddingHorizontal: 10,
        paddingTop: 10,
        paddingBottom: 20 + Math.max(bottomInset, safeBottom),
        gap: 8,
      };
    }
    const padX = settingsWideSurfaceContext?.()?.contentPaddingHorizontal?.() ?? 24;
    return {
      ...page,
      paddingHorizontal: padX,
      paddingTop: 14,
      paddingBottom: 28 + Math.max(bottomInset, safeBottom),
      gap: 13,
    };
  }
  const androidHeaderInset = androidNavigationHeaderTopInset();
  return {
    ...page,
    paddingTop: androidHeaderInset > 0 ? androidHeaderInset + 4 : page.paddingTop,
    paddingBottom: page.paddingBottom + Math.max(bottomInset, safeBottom),
  };
}

// NSH's resolved color tokens are #rrggbbaa. CSS's sRGB mix premultiplies alpha;
// the transparent case is also used by the Web card border and row dividers.
const settingsBorder = (divider = false) => withAlpha(isDesktop() ? desktopPalette().foreground : token('foreground'), readDark() ? (divider ? .02 : .03) : (divider ? .06 : .08));
const settingsInteraction = () => nativeAppearance.current()?.webTheme?.[readDark() ? 'dark' : 'light'].colors.interactive.hover ?? token('accent');

export function settingsType(role: 'section' | 'label' | 'helper', label?: string): TextStyle {
  const { fontFamily, fontSize } = nativeChatTextStyle('uiLabel');
  if (role === 'label') return { fontFamily, fontSize, lineHeight: 22, fontWeight: '400' };
  if (role === 'section') return { fontFamily, fontSize: label && /^[\p{Script=Latin}\p{Number}\p{Punctuation}\p{Separator}]+$/u.test(label) ? 13 : 12.5, lineHeight: 16, fontWeight: '600' };
  return { fontFamily, fontSize: 12, lineHeight: 16, fontWeight: '400' };
}

/** A non-sticky action header inside the owning editor's Scroll. */
export function SettingsActionHeader(props: { children?: JSX.Element; actions: JSX.Element; section?: boolean; testID?: string }) {
  const wide = () => settingsWideSurface();
  return <View testID={props.testID} class="flex-row items-center justify-between" style={{ ...(wide() ? WIDE_SETTINGS_DENSITY.actionHeader : nativeDensity().settings.actionHeader), ...(props.section ? { paddingVertical: 0, paddingBottom: isDesktop() || wide() ? 2 : 0 } : {}) }}>
    <View class="flex-1 min-w-0">{props.children}</View>
    <View class="flex-row flex-wrap items-center justify-end" style={wide() ? WIDE_SETTINGS_DENSITY.actionCluster : nativeDensity().settings.actionCluster}>{props.actions}</View>
  </View>;
}

export function SettingsGroup(props: { children?: JSX.Element; testID?: string; label?: string; description?: string; actions?: JSX.Element; alignWithRows?: boolean }) {
  const wide = () => settingsWideSurface();
  const inset = () => settingsRowGeometry().paddingHorizontal + 1;
  const captionStyle = () => props.alignWithRows ? { paddingHorizontal: inset() } : (wide() ? WIDE_SETTINGS_DENSITY.groupCaption : nativeDensity().settings.groupCaption);
  const label = () => <If when={!!props.label}><Text style={{ ...captionStyle(), ...settingsType('section', props.label), color: settingsPalette().groupLabel }}>{props.label}</Text></If>;
  return <View testID={props.testID} class="flex-col min-w-0" style={wide() ? WIDE_SETTINGS_DENSITY.group : nativeDensity().settings.group}>
    <If when={!!props.actions} else={label}><SettingsActionHeader section actions={props.alignWithRows ? <View style={{ marginRight: inset() }}>{props.actions}</View> : props.actions}>{label()}</SettingsActionHeader></If>
    <View class="flex-col min-w-0 overflow-hidden" style={settingsCardStyle()}>{props.children}</View>
    <If when={!!props.description}><Text style={{ ...captionStyle(), ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{props.description}</Text></If>
  </View>;
}

type SettingsRowProps = { label?: string; description?: string; children?: JSX.Element; footer?: JSX.Element; layout?: 'inline' | 'stacked' | 'flush'; separated?: boolean; dividerInset?: number; testID?: string };

/** Padding, copy/value layout and the optional inter-row divider belong here. */
export function SettingsRow(props: SettingsRowProps & { centered?: boolean; labelIcon?: IconName; labelAccessory?: JSX.Element; onLabelPress?: () => void; labelDisabled?: boolean; labelPressed?: boolean; rowHighlight?: boolean; accessibilityLabel?: string }) {
  const inline = () => !props.layout || props.layout === 'inline', hasCopy = () => !!props.label || !!props.description;
  const wide = () => settingsWideSurface();
  const compactMasterRow = () => (isDesktop() || wide()) && settingsCompactPane?.() === true;
  const highlightRow = () => (isDesktop() || wide()) && !!props.onLabelPress && props.rowHighlight !== false;
  const rowMetrics = () => (wide() ? WIDE_SETTINGS_DENSITY.row : nativeDensity().settings.row);
  const rowCols = () => (wide() ? WIDE_SETTINGS_DENSITY.rowColumns : nativeDensity().settings.rowColumns);
  const rowCopyStyle = () => (wide() ? WIDE_SETTINGS_DENSITY.rowCopy : nativeDensity().settings.rowCopy);
  const rowValStyle = () => (wide() ? WIDE_SETTINGS_DENSITY.rowValue : nativeDensity().settings.rowValue);
  const rowValLimit = () => (wide() ? WIDE_SETTINGS_DENSITY.rowValueLimit : nativeDensity().settings.rowValueLimit);
  const rowStyle = () => ({
    ...(props.layout === 'flush' ? {} : rowMetrics()),
    ...(props.centered ? { justifyContent: 'center' as const } : {}),
    ...(highlightRow() && props.labelPressed ? { backgroundColor: settingsInteraction() } : {}),
  });
  const copyText = () => <View class="flex-col min-w-0" style={rowCopyStyle()}>
    <If when={!!props.label}><Text style={{ ...settingsType('label'), color: settingsPalette().label, ...(compactMasterRow() ? { numberOfLines: 1, textOverflow: 'ellipsis' } : {}) }}>{props.label}</Text></If>
    <If when={!!props.description}><Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel, ...(compactMasterRow() ? { numberOfLines: 1, textOverflow: 'ellipsis' } : {}) }}>{props.description}</Text></If>
  </View>;
  const copy = () => <If when={!!props.labelIcon} else={copyText}>
    <View class="flex-row items-center gap-2 min-w-0">
      <Icon name={props.labelIcon!} size={22} strokeWidth={1.65} color={settingsPalette().label} style={{ flexShrink: 0 }} />
      <View class="shrink min-w-0">{copyText()}</View>
      {props.labelAccessory}
    </View>
  </If>;
  return <View testID={props.testID} class="flex-col min-w-0 relative" style={rowStyle()}
    hoverStyle={highlightRow() && !props.labelDisabled ? { backgroundColor: settingsInteraction() } : undefined}>
    <If when={!!props.separated}><View accessible={false} style={{ position: 'absolute', top: 0, left: props.dividerInset ?? (isDesktop() || compactMasterRow() ? 0 : wide() ? WIDE_SETTINGS_DENSITY.dividerInset : nativeDensity().settings.dividerInset), right: 0, height: nativeDensity().settings.dividerWidth, backgroundColor: settingsPalette().divider, pointerEvents: 'none' }} /></If>
    <View class={inline() ? 'flex-row items-center min-w-0' : 'flex-col min-w-0'} style={inline() ? rowCols() : rowValStyle()}>
      <If when={hasCopy()}><View class={inline() ? 'flex-1 min-w-0' : 'min-w-0'}>
        <If when={!!props.onLabelPress} else={copy}>
          <View role="button" accessible accessibilityLabel={props.accessibilityLabel ?? props.label} accessibilityDescription={props.description}
            accessibilityState={{ pressed: props.labelPressed, disabled: props.labelDisabled }} disabled={props.labelDisabled} onPress={() => props.onLabelPress?.()}>{copy()}</View>
        </If>
      </View></If>
      <View class={inline() ? 'shrink min-w-0' : 'flex-col min-w-0'} style={inline() ? (hasCopy() ? { maxWidth: '60%' } : { flex: 1 }) : undefined}>
        <View class={inline() ? (hasCopy() ? 'flex-row items-center justify-end min-w-0' : 'flex-row flex-wrap items-center justify-end min-w-0') : 'flex-col min-w-0'}
          style={inline() ? { ...rowValStyle(), ...(hasCopy() ? { maxWidth: rowValLimit() } : {}) } : undefined}>{props.children}</View>
      </View>
    </View>
    {props.footer}
  </View>;
}

export function SettingsField(props: SettingsRowProps & { descriptionPlacement?: 'inside' | 'outside' }) {
  return <SettingsGroup description={props.descriptionPlacement === 'outside' ? props.description : undefined}>
    <SettingsRow label={props.label} description={props.descriptionPlacement === 'outside' ? undefined : props.description} footer={props.footer} layout={props.layout} testID={props.testID}>{props.children}</SettingsRow>
  </SettingsGroup>;
}

/** Full-width iOS inset-grouped action row for page-level actions inside a SettingsGroup card. */
export function SettingsActionRow(props: { label: string; onPress: () => void; disabled?: boolean; tone?: 'default' | 'accent' | 'destructive'; separated?: boolean; testID?: string; accessibilityLabel?: string }) {
  const color = () => { const p = settingsPalette(); return props.tone === 'destructive' ? p.badgeDot : props.tone === 'accent' ? p.accent : p.label; };
  if (isDesktop() || settingsWideSurface()) {
    return <SettingsRow layout="flush" separated={props.separated} dividerInset={0}>
      <Button testID={props.testID} accessibilityLabel={props.accessibilityLabel ?? props.label} disabled={props.disabled} onPress={props.onPress}
        class="flex-row items-center justify-start disabled:opacity-40" style={settingsRowGeometry()}
        activeStyle={{ backgroundColor: token('accent') }}
        hoverStyle={isDesktop() && !props.disabled ? { backgroundColor: settingsInteraction() } : undefined}>
        <Text style={{ ...settingsType('label'), fontWeight: '500', color: color() }}>{props.label}</Text>
      </Button>
    </SettingsRow>;
  }
  return <SettingsRow layout="flush" separated={props.separated} dividerInset={0}>
    <Button testID={props.testID} accessibilityLabel={props.accessibilityLabel ?? props.label} disabled={props.disabled} onPress={props.onPress}
      class="flex-row items-center justify-center disabled:opacity-40" activeStyle={{ backgroundColor: token('accent') }} style={nativeDensity().settings.row}
      hoverStyle={isDesktop() && !props.disabled ? { backgroundColor: settingsInteraction() } : undefined}>
      <Text class="text-center" style={{ ...settingsType('label'), fontWeight: '500', color: color() }}>{props.label}</Text>
    </Button>
  </SettingsRow>;
}

export function SettingsValue(props: { children?: JSX.Element; numeric?: boolean; shrink?: boolean; numberOfLines?: number }) {
  const lines = () => props.numberOfLines ?? 1;
  return <Text class={props.shrink === false ? 'shrink-0' : 'shrink min-w-0'} style={{ ...settingsType('label'), color: settingsPalette().value, textAlign: 'right', fontVariant: props.numeric ? ['tabular-nums'] : undefined, ...(lines() > 0 ? { numberOfLines: lines(), textOverflow: 'ellipsis' } : {}) }}>{props.children}</Text>;
}

/** Controlled editor; no value coercion, write or document lifecycle here. */
export function SettingsTextInput(props: Omit<InputProps, 'class' | 'style' | 'onChange'> & { onChange: (value: string) => void; inputStyle?: TextStyle; bordered?: boolean; fullWidth?: boolean; suffix?: string }) {
  const isDesktopNumeric = () => isDesktop() && !props.multiline && (props.keyboardType === 'decimal-pad' || props.keyboardType === 'number-pad' || props.keyboardType === 'numeric');
  if (isDesktopNumeric()) {
    const hasSuffix = () => !!props.suffix;
    const boxWidth = () => props.inputStyle?.width ?? (hasSuffix() ? 76 : 68);
    return (
      <View
        class="shrink-0 flex-row items-center rounded-md bg-transparent"
        style={{
          height: 28,
          width: boxWidth(),
          paddingHorizontal: 8,
          gap: 4,
          borderWidth: 1,
          borderColor: settingsBorder(),
          opacity: props.disabled ? 0.5 : 1,
        }}
        hoverStyle={props.disabled ? undefined : { backgroundColor: settingsInteraction() }}
      >
        <Input
          {...props}
          class="flex-1 min-w-0 bg-transparent text-foreground"
          style={{
              ...settingsType('label'),
              color: desktopPalette().foreground,
              fontSize: 13,
            lineHeight: 18,
            height: 26,
            paddingHorizontal: 0,
            paddingVertical: 0,
            borderWidth: 0,
            textAlign: 'right',
            fontVariant: ['tabular-nums'],
            ...props.inputStyle,
            width: undefined,
          }}
          onChange={event => props.onChange(event.value)}
        />
        <If when={hasSuffix()}>
          <Text class="shrink-0 text-xs" style={{ color: token('muted-foreground'), lineHeight: 16 }}>
            {props.suffix}
          </Text>
        </If>
      </View>
    );
  }
  const appearance = () => {
    const wide = settingsWideSurface();
    return {
      ...settingsType('label'), ...(props.multiline ? (wide ? WIDE_SETTINGS_DENSITY.multiline : nativeDensity().settings.multiline) : (wide ? WIDE_SETTINGS_DENSITY.control : nativeDensity().settings.control)),
      ...(isDesktop() ? { color: desktopPalette().foreground } : {}),
      width: props.multiline || props.fullWidth ? '100%' as const : nativeDensity().settings.inputWidth, maxWidth: '100%' as const,
      textAlign: props.multiline ? 'left' as const : 'right' as const, ...(props.multiline ? { textAlignVertical: 'top' as const } : {}),
      borderWidth: 1, borderColor: (props.bordered ?? (!props.multiline && !!props.placeholder && !props.value)) ? settingsBorder() : 'transparent', ...props.inputStyle,
    };
  };
  // Keep reactive props on the actual Input; unwrap only the shared presentation options.
  return <Input {...props} class="shrink min-w-0 bg-transparent text-foreground android:placeholder:text-foreground/70" style={appearance()}
    focusStyle={props.disabled ? undefined : { backgroundColor: settingsInteraction() }} hoverStyle={props.disabled ? undefined : { backgroundColor: settingsInteraction() }}
    onChange={event => props.onChange(event.value)} />;
}

export function SettingsNumberInput(props: Omit<InputProps, 'class' | 'style' | 'onChange' | 'keyboardType' | 'multiline'> & { onChange: (value: string) => void; inputStyle?: TextStyle; bordered?: boolean; suffix?: string }) {
  return <SettingsTextInput {...props} keyboardType="decimal-pad" />;
}

export function SettingsInputRow(props: { label?: string; description?: string; separated?: boolean; layout?: 'inline' | 'stacked'; testID?: string; accessibilityLabel?: string; accessibilityDescription?: string; value: string; placeholder?: string; disabled?: boolean; multiline?: boolean; masked?: boolean; fullWidth?: boolean; bordered?: boolean; keyboardType?: InputProps['keyboardType']; inputStyle?: TextStyle; suffix?: string; onChange: (value: string) => void; children?: JSX.Element; footer?: JSX.Element }) {
  return <SettingsRow label={props.label} description={props.description} separated={props.separated} layout={props.layout ?? (props.multiline ? 'stacked' : 'inline')} footer={props.footer}>
    <SettingsTextInput testID={props.testID} accessibilityLabel={props.accessibilityLabel ?? props.label} accessibilityDescription={props.accessibilityDescription} value={props.value} placeholder={props.placeholder} disabled={props.disabled} multiline={props.multiline} masked={props.masked} fullWidth={props.fullWidth} bordered={props.bordered} keyboardType={props.keyboardType} inputStyle={props.inputStyle} suffix={props.suffix} autoCapitalize="none" autoCorrect={false} onChange={props.onChange} />
    {props.children}
  </SettingsRow>;
}

/** Share the syntax editor across platforms, falling back only on hosts without Editor. */
export function SettingsCodeEditor(props: {
  editorRef?: (editor: EditorRef) => void;
  diagnostics?: EditorDiagnostic[];
  onFocus?: () => void;
  onBlur?: () => void;
  testID?: string;
  accessibilityLabel?: string;
  value: string;
  placeholder?: string;
  language?: string;
  disabled?: boolean;
  minRows?: number;
  maxRows?: number;
  maxHeight?: number;
  lineNumbers?: boolean;
  variant?: 'flush' | 'inset';
  fontFamily?: string;
  fontSize?: number;
  lineHeight?: number;
  onChange: (value: string) => void;
}) {
  const codeStyle = () => nativeChatTextStyle('code');
  const fontFamily = () => props.fontFamily ?? codeStyle().fontFamily;
  const fontSize = () => props.fontSize ?? codeStyle().fontSize ?? 13;
  const lineHeight = () => props.lineHeight ?? codeStyle().lineHeight ?? Math.round(fontSize() * 1.5);
  const dark = () => readDark();
  const inset = () => (props.variant ?? 'inset') === 'inset';
  const containerStyle = (): ViewStyle => ({
    width: '100%',
    overflow: 'hidden',
    backgroundColor: inset()
      ? (dark() ? 'rgba(0, 0, 0, 0.22)' : 'rgba(15, 23, 42, 0.028)')
      : (dark() ? 'rgba(0, 0, 0, 0.14)' : 'rgba(15, 23, 42, 0.02)'),
    paddingVertical: inset() ? 6 : 8,
    paddingHorizontal: inset() ? 4 : 6,
    ...(inset()
      ? {
          borderRadius: 10,
          borderWidth: 0.5,
          borderColor: dark() ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.09)',
          ...(platform.os === 'macos' ? { borderCurve: 'continuous' as const } : {}),
        }
      : {}),
    ...(props.disabled ? { opacity: 0.6 } : {}),
  });
  return (
    <If
      when={typeof Editor !== 'undefined'}
      else={() => (
        <SettingsTextInput
          testID={props.testID}
          accessibilityLabel={props.accessibilityLabel}
          placeholder={props.placeholder}
          value={props.value}
          multiline
          fullWidth
          disabled={props.disabled}
          inputStyle={{ fontFamily: fontFamily(), ...(props.fontSize !== undefined ? { fontSize: props.fontSize } : {}), ...(props.lineHeight !== undefined ? { lineHeight: props.lineHeight } : {}) }}
          autoCapitalize="none"
          autoCorrect={false}
          onChange={props.onChange}
        />
      )}
    >
      <View style={containerStyle()}>
        <Editor
          ref={editor => props.editorRef?.(editor)}
          diagnostics={props.diagnostics}
          onFocus={props.onFocus}
          onBlur={props.onBlur}
          testID={props.testID}
          accessibilityLabel={props.accessibilityLabel}
          value={props.value}
          placeholder={props.placeholder}
          language={props.language ?? 'markdown'}
          readOnly={props.disabled}
          softWrap
          lineNumbers={props.lineNumbers ?? true}
          folding={false}
          completion={false}
          indentGuides={false}
          scrollBeyondLastLine={false}
          scrollbarInset={{ top: 4, bottom: 4, right: 4 }}
          minRows={props.minRows ?? 4}
          maxRows={props.maxRows ?? 12}
          fontFamily={fontFamily()}
          fontSize={fontSize()}
          lineHeight={lineHeight()}
          style={{ width: '100%', backgroundColor: 'transparent', ...(props.maxHeight !== undefined ? { maxHeight: props.maxHeight } : {}) }}
          styles={{
            gutter: { backgroundColor: 'transparent' },
            activeLine: { backgroundColor: dark() ? 'rgba(255, 255, 255, 0.035)' : 'rgba(15, 23, 42, 0.035)' },
          }}
          onChange={e => { if (!props.disabled) props.onChange(e.value); }}
        />
      </View>
    </If>
  );
}

export function SettingsSelect(props: { mobileSheet?: boolean; label: string; value: string; items: SelectItem[]; onChange: (value: string) => void; disabled?: boolean; searchable?: boolean; searchResults?: NativeSelectProps['searchResults']; renderIcon?: (value: string) => JSX.Element; triggerSize?: { height: number; borderRadius: number }; testID?: string }) {
  const open = signal(false);
  const controlStyle = () => {
    const base = settingsWideSurface() ? WIDE_SETTINGS_DENSITY.control : nativeDensity().settings.control;
    return props.triggerSize ? { ...base, ...props.triggerSize, minHeight: props.triggerSize.height } : base;
  };
  const interaction = () => props.disabled ? undefined : { backgroundColor: settingsPalette().rowHover, borderRadius: controlStyle().borderRadius };
  return <Select value={props.value} items={props.items} disabled={props.disabled} searchable={props.searchable} searchResults={props.searchResults} testID={props.testID} accessibilityLabel={props.label} searchAccessibilityLabel={props.label} searchPlaceholder={props.label}
    renderItem={props.renderIcon ? entry => <View class="flex-row items-center flex-1 min-w-0" style={{ gap: 8 }}>
      {props.renderIcon?.(entry.value)}
      <Text class="flex-1 min-w-0" style={{ ...settingsType('label'), color: settingsPalette().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>{entry.title}</Text>
      <If when={entry.value === props.value}><Icon name="check" size={isDesktop() ? 14 : 18} color={settingsPalette().label} /></If>
    </View> : undefined}
    settingsMenu={!props.mobileSheet} class="shrink min-w-0" popupStyle={isDesktop() ? undefined : settingsCanvasStyle()} onOpenChange={e => open.set(e.open)} focusStyle={interaction()} hoverStyle={interaction()} onChange={e => { if (e.value != null) props.onChange(e.value); }}
    trigger={<View class="flex-row items-center justify-end min-w-0" style={{ ...controlStyle(), borderWidth: 1, borderColor: 'transparent', backgroundColor: open() && !props.disabled ? settingsPalette().rowHover : 'transparent', gap: 4 }}>
      {props.renderIcon?.(props.value)}
      <Text class="shrink min-w-0" style={{ ...settingsType('label'), color: settingsPalette().value, numberOfLines: 1, textOverflow: 'ellipsis' }}>{props.items.find(i => i.value === props.value)?.title ?? (props.value || props.label)}</Text>
      <Icon name={isDesktop() || settingsWideSurface() ? 'arrow-down-s' : 'arrow-right-s'} size={14} color={settingsPalette().chevron} />
    </View>} />;
}

export function SettingsSelectRow(props: { mobileSheet?: boolean; label: string; description?: string; separated?: boolean; testID?: string; selectLabel?: string; value: string; items: SelectItem[]; disabled?: boolean; searchable?: boolean; searchResults?: NativeSelectProps['searchResults']; onChange: (value: string) => void; children?: JSX.Element; footer?: JSX.Element }) {
  return <SettingsRow label={props.label} description={props.description} separated={props.separated} footer={props.footer}>
    <SettingsSelect mobileSheet={props.mobileSheet} testID={props.testID} label={props.selectLabel ?? props.label} value={props.value} items={props.items} disabled={props.disabled} searchable={props.searchable} searchResults={props.searchResults} onChange={props.onChange} />
    {props.children}
  </SettingsRow>;
}

/** One segmented material for every Settings choice: recessed track plus a raised thumb on the selected option.
 * `fill` stretches the track across its row and shares the width equally between options. */
export function settingsSegmentedTrack(options: { fill?: boolean; disabled?: boolean } = {}): ViewStyle {
  if (isDesktop()) {
    return {
      ...desktopGlassSegmentTrackStyle(8),
      padding: 2,
      opacity: options.disabled ? 0.5 : 1,
      ...(options.fill ? { alignSelf: 'stretch' as const } : {}),
    };
  }
  const dark = readDark(), track = settingsWideSurface() ? WIDE_SETTINGS_DENSITY.switchTrack : nativeDensity().settings.switchTrack;
  return { ...track, backgroundColor: settingsPalette(dark).switchTrack, borderWidth: 0.5, borderColor: dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)', opacity: options.disabled ? .5 : 1, ...(options.fill ? { alignSelf: 'stretch' as const } : {}) };
}

export function settingsSegmentedOption(selected: boolean, options: { fill?: boolean } = {}): ViewStyle {
  if (isDesktop()) {
    return {
      ...nativeDensity().settings.switchOption,
      ...(options.fill ? { flexGrow: 1, flexBasis: 0, minWidth: 0 } : {}),
      ...(selected
        ? desktopGlassSegmentThumbStyle(6)
        : { borderWidth: 0.5, borderColor: 'transparent', backgroundColor: 'transparent' }),
    };
  }
  const dark = readDark(), os = platform?.os, opt = settingsWideSurface() ? WIDE_SETTINGS_DENSITY.switchOption : nativeDensity().settings.switchOption;
  return {
    ...opt, borderWidth: 0.5, borderColor: selected ? (dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.06)') : 'transparent',
    ...(options.fill ? { flexGrow: 1, flexBasis: 0, minWidth: 0 } : {}),
    ...(selected ? { backgroundColor: settingsPalette(dark).switchThumb, ...(dark ? { borderTopColor: 'rgba(255, 255, 255, 0.24)' } : {}),
      ...(os === 'android' ? (dark ? { borderBottomColor: 'rgba(0, 0, 0, 0.38)', backgroundImage: 'linear-gradient(to bottom, rgba(255, 255, 255, 0.06), transparent)' } : { borderBottomColor: 'rgba(0, 0, 0, 0.14)' }) : { boxShadow: [{ x: 0, y: 1, blur: dark ? 3 : 2, color: dark ? '#00000080' : '#00000018' }] }) } : {}),
  };
}

export const settingsSegmentedText = (selected: boolean): TextStyle => {
  if (isDesktop()) {
    const p = desktopPalette();
    return { ...settingsType('label'), fontWeight: selected ? '600' : '400', color: selected ? p.foreground : p.mutedForeground, textAlign: 'center' };
  }
  const dark = readDark();
  return { ...settingsType('label'), fontWeight: selected ? '600' : '400', color: selected ? (dark ? '#F5F5F7' : '#1C1C1E') : (dark ? '#98989D' : '#6E6E73'), textAlign: 'center' };
};

/** Trailing iOS selection mark for option cards: filled accent disc with a check, or an empty hairline ring. */
export function SettingsSelectionMark(props: { selected: boolean }) {
  const p = () => settingsPalette();
  return <View accessible={false} class="shrink-0 items-center justify-center" style={{ width: 22, height: 22, borderRadius: 11, borderWidth: props.selected ? 0 : 1.5, borderColor: p().chevron, backgroundColor: props.selected ? p().accent : 'transparent' }}>
    <If when={props.selected}><Icon name="check" size={14} color="#FFFFFF" strokeWidth={2.6} /></If>
  </View>;
}

/** Trailing check of a single-choice list row; an empty slot keeps the label column steady. */
export function SettingsCheckMark(props: { selected: boolean }) {
  return <View accessible={false} class="shrink-0 items-center justify-center" style={{ width: 20, height: 20 }}><If when={props.selected}><Icon name="check" size={18} color={settingsPalette().accent} strokeWidth={2.4} /></If></View>;
}

type SettingsSwitchProps = { checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean; accessibilityLabel: string; testID?: string };
const settingsSwitchOptions = [false, true] as const;

/** Accessible two-choice Boolean control, with native roving focus outside UIKit. */
export function SettingsSwitch(props: SettingsSwitchProps & { size?: 'default' | 'large' }) {
  const large = () => props.size === 'large';
  const selected = (v: boolean) => v === props.checked, select = (v: boolean) => { if (!props.disabled && !selected(v)) props.onChange(v); };
  const label = (v: boolean) => t(v ? 'settings.switch.on' : 'settings.switch.off');
  return <View testID={props.testID} role="group" accessibilityLabel={props.accessibilityLabel} class="flex-row items-center shrink-0" style={{ ...settingsSegmentedTrack({ disabled: props.disabled }), ...(large() ? { padding: 3, borderRadius: 17 } : {}) }}>
    <Each of={settingsSwitchOptions} key={v => String(v)}>{v => <View testID={props.testID ? `${props.testID}-${v() ? 'on' : 'off'}` : undefined} role="radio" accessible accessibilityLabel={label(v())} accessibilityState={{ checked: selected(v()), selected: selected(v()), disabled: props.disabled }}
      disabled={props.disabled} onPress={() => select(v())} focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('ring') }} class="items-center justify-center shrink-0" style={{ ...settingsSegmentedOption(selected(v())), ...(large() ? { minWidth: 80, minHeight: 44, paddingHorizontal: 16, borderRadius: 14 } : {}), pointerEvents: 'box-only' }}>
      <Text accessibilityElementsHidden style={{ ...settingsSegmentedText(selected(v())), ...(large() ? { fontSize: 16, lineHeight: 22 } : {}), numberOfLines: 1 }}>{label(v())}</Text>
    </View>}</Each>
  </View>;
}

export function SettingsToggleRow(props: Omit<SettingsSwitchProps, 'accessibilityLabel'> & { label: string; accessibilityLabel?: string; description?: string; separated?: boolean }) {
  return <SettingsRow label={props.label} description={props.description} separated={props.separated} accessibilityLabel={props.accessibilityLabel}
    labelDisabled={props.disabled} labelPressed={props.checked} rowHighlight={false} onLabelPress={() => { if (!props.disabled) props.onChange(!props.checked); }}>
    <SettingsSwitch checked={props.checked} onChange={props.onChange} disabled={props.disabled} accessibilityLabel={props.accessibilityLabel ?? props.label} testID={props.testID} />
  </SettingsRow>;
}

export async function confirmSettingsAction(options: { title: string; description?: string; confirmLabel: string; confirmId?: string; cancelLabel?: string; destructive?: boolean; current?: () => boolean }): Promise<boolean> {
  if (options.current && !options.current()) return false;
  const id = options.confirmId ?? 'confirm';
  const answer = await AlertDialog.show({
    title: options.title, ...(options.description ? { description: options.description } : {}),
    actions: [{ id: 'cancel', label: options.cancelLabel ?? t('settings.common.actions.cancel'), role: 'cancel' }, { id, label: options.confirmLabel, ...(options.destructive !== false ? { role: 'destructive' } : {}) }],
  });
  return (!options.current || options.current()) && answer.action === id;
}

export const confirmDiscardChanges = (options: { uncertain?: boolean; current?: () => boolean } = {}): Promise<boolean> => confirmSettingsAction({
  title: t('filesView.unsaved.title'), confirmLabel: t('filesView.unsaved.discard'), confirmId: 'discard', current: options.current,
  description: t(options.uncertain ? 'settings.yuri.sessionRetention.result.uncertain' : 'sessions.scheduledTasks.workspace.confirm.discardChanges'),
});

/** Replaces manual cross-page revision signals via kit's shared queryClient cache bus. */
export function useSettingsInvalidation(options: { key: QueryKey; enabled: () => boolean; active?: () => boolean; refreshOnActivate?: boolean; busy: () => boolean; current: () => boolean; onRefresh: () => void }) {
  let dirty = false, wasActive = options.active?.() === true;
  cleanup(queryClient.subscribe(options.key, event => {
    if (event !== 'invalidate' || !options.enabled()) return;
    if (!untracked(options.busy) && untracked(options.current)) options.onRefresh(); else dirty = true;
  }));
  effect(() => {
    const active = options.active ? options.active() : true, busy = options.busy(), current = options.current();
    if (options.active && active && !wasActive && (options.refreshOnActivate || options.enabled())) dirty = true;
    wasActive = active;
    if (dirty && !busy && current && (options.refreshOnActivate || options.enabled())) { dirty = false; untracked(options.onRefresh); }
  });
  return () => queryClient.invalidateQueries(options.key);
}

export function settingsLifetime() {
  const generation = epoch(), connection = app.connection()?.id, request = captureHostRequest();
  let alive = true;
  cleanup(() => { alive = false; });
  const current = () => alive && generation === epoch() && connection === app.connection()?.id;
  const lane = settingsOperationLifetime({ generation, scope: null, current, request }, () => true);
  return { busy: lane.busy, error: lane.error, notice: lane.notice, ready: lane.ready, current, request, transaction: lane.operation()?.transaction ?? createSettingsTransaction(request, current), perform: (work: () => Promise<void>) => lane.perform(work) };
}

export type SettingsHostOperation = ReturnType<typeof captureHostOperation>;
export type SettingsOperation = Readonly<SettingsHostOperation & { transaction: ReturnType<typeof createSettingsTransaction> }>;

/** Opt-in lane lifetime. Existing constructor request aliases remain fixed; pages
 * using this owner must capture an operation at every asynchronous entry. */
export function settingsOperationLifetime(initial: SettingsHostOperation | null, active: () => boolean) {
  const busy = signal(false), error = signal(''), notice = signal(''), ready = signal(false), operation = signal<SettingsOperation | null>(null);
  let alive = true;
  const retireOperation = () => { operation.set(null); busy.set(false); };
  function replaceOperation(next: SettingsHostOperation) {
    if (!alive || !next.current()) return null;
    retireOperation();
    const current = () => alive && operation() === lane && next.current() && active();
    const request: SettingsHostOperation['request'] = async (path, method, body) => {
      if (!current()) throw new Error('settings_operation_stale');
      const result = await next.request(path, method, body);
      if (!current()) throw new Error('settings_operation_stale');
      return result;
    };
    const lane: SettingsOperation = Object.freeze({ ...next, current, request, transaction: createSettingsTransaction(request, current) });
    operation.set(lane);
    return lane;
  }
  if (initial) replaceOperation(initial);
  cleanup(() => { alive = false; retireOperation(); });
  async function perform(work: (captured: SettingsOperation) => Promise<void>, captured = operation()) {
    if (!captured?.current() || busy()) return;
    busy.set(true); error.set(''); notice.set('');
    try { await work(captured); }
    catch (failure) { if (captured.current()) error.set(failure instanceof Error ? failure.message : t('settings.voice.volcengine.saveFailed')); }
    finally { if (operation() === captured) busy.set(false); }
  }
  return { busy, error, notice, ready, current: () => operation()?.current() === true, perform, operation, replaceOperation, retireOperation };
}

/** Persistent editor owner. Only confirmed same-Host authority replaces its lane;
 * the caller keeps form/controller state and captures operation per event. */
export function settingsPageLifetime(active: () => boolean = () => true, override?: () => SettingsHostOperation | null | undefined) {
  const initialOverride = override?.();
  const state = settingsOperationLifetime(initialOverride === undefined ? captureHostOperation() : initialOverride, active);
  const scope = createScopeLane({ requireLifecycleActive: false });
  const listeners = new Set<(operation: SettingsOperation | null) => void>();
  const sync = (next: SettingsHostOperation | null) => {
    const prev = state.operation();
    if (!next?.current()) { if (prev) { state.retireOperation(); listeners.forEach(fn => fn(null)); } return; }
    if (prev && prev.generation === next.generation && prev.scope?.hostID === next.scope?.hostID && prev.scope?.lease === next.scope?.lease) return;
    const replaced = state.replaceOperation(next);
    listeners.forEach(fn => fn(replaced));
  };
  if (override) effect(() => { const fromScope = scope.lane(), injected = override(), retired = !scope.displayCurrent(); untracked(() => sync(retired ? null : injected === undefined ? fromScope : injected)); });
  else { if (scope.lane()) sync(scope.lane()); cleanup(scope.onLane(sync)); }
  cleanup(() => { listeners.clear(); });
  return { ...state, identityKey: scope.identityKey, observeOperation(fn: (operation: SettingsOperation | null) => void) { listeners.add(fn); return () => listeners.delete(fn); } };
}

/** Shared raw-request lane lifecycle for controller-backed Settings panels (GitHub, Git credentials, About, etc.). */
export function useSettingsLaneController<TState, TDeps extends { current: () => boolean; changed?: (state: TState) => void }, TController extends { state: () => TState; replaceLane: (next: TDeps) => void; setActive?: (active: boolean) => unknown; dispose: () => void }>(options: {
  active: () => boolean;
  retainVisibleDesktop?: boolean;
  injected?: TDeps;
  buildDeps: (current: () => boolean, op: SettingsOperation | null, changed: (next: TState) => void) => TDeps;
  create: (deps: TDeps) => TController;
  onSync?: (active: boolean, renewed: boolean, controller: TController) => void;
}) {
  const visiblePage = () => options.active() && (options.retainVisibleDesktop && isDesktop() ? lifecycle() !== 'background' : lifecycle() === 'active');
  const lifetime = settingsPageLifetime(visiblePage);
  // Each assigned lane owns one raw sender; replacement never redirects lease cleanup.
  let authority: object | null = null;
  const build = (op: SettingsOperation | null, changed: (next: TState) => void): TDeps => {
    const tok = {}; authority = tok;
    return options.buildDeps(() => authority === tok && op?.current() === true, op, changed);
  };
  const state = signal<TState>(undefined as TState);
  const deps: TDeps = options.injected
    ? { ...options.injected, changed: (next: TState) => { state.set(next); options.injected!.changed?.(next); } }
    : build(lifetime.operation(), next => state.set(next));
  const controller = options.create(deps);
  state.set(controller.state());
  const current = () => options.injected ? deps.current() : lifetime.current();
  const active = () => visiblePage() && current();
  let assigned = lifetime.operation();
  effect(() => {
    const visible = active(), op = visible ? lifetime.operation() : null;
    untracked(() => {
      const renewed = !options.injected && assigned !== op;
      if (renewed) { assigned = op; controller.replaceLane(build(op, next => state.set(next))); }
      controller.setActive?.(visible);
      options.onSync?.(visible, renewed, controller);
    });
  });
  cleanup(() => controller.dispose());
  return { controller, state, active, lifetime };
}

/** Page outcomes float as a transient toast; Settings pages never reserve an inline error line or a retry row. */
export function SettingsFeedback(props: { state: { error: () => string; notice: () => string }; testID?: string }) {
  const message = createToastSignal(() => { const e = props.state.error(), n = props.state.notice(); return e ? { kind: 'error', title: e } : n ? { kind: 'success', title: n } : null; });
  return <NativeToast testID={props.testID ?? 'settings-feedback'} message={message()} />;
}

/** A failure reported as a toast; `title` empty hides it. */
export function SettingsErrorToast(props: { testID: string; title: string | null | undefined | false; description?: string }) {
  const message = createToastSignal(() => props.title ? { kind: 'error', title: props.title, description: props.description || undefined } : null);
  return <NativeToast testID={props.testID} message={message()} />;
}

/** Shared scrollable Settings page shell with pull-to-refresh, loading overlay, feedback toast, and extra overlays. */
export function SettingsScrollPage(props: {
  scrollTestID?: string; scrollRef?: (ref: ScrollRef | null) => void; onScroll?: (event: ScrollEvent) => void;
  onRefresh?: () => void; loading?: boolean; active?: boolean;
  feedback?: { error: () => string; notice: () => string }; feedbackTestID?: string; overlay?: JSX.Element; children?: JSX.Element;
}) {
  return <View class="flex-1" style={settingsCanvasStyle()}>
    <Scroll testID={props.scrollTestID} ref={props.scrollRef} class="flex-1" contentStyle={settingsPageContent()}
      onScroll={props.onScroll} onScrollDragEnd={props.onRefresh ? settingsPullToRefresh(props.onRefresh) : undefined}>
      {props.children}
    </Scroll>
    <If when={props.loading === true}><SettingsSheetLoading active={props.active} /></If>
    <If when={!!props.feedback}><SettingsFeedback state={props.feedback!} testID={props.feedbackTestID} /></If>
    {props.overlay}
  </View>;
}
