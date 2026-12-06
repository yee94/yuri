import { cleanup, colorScheme, computed, effect, lifecycle, platform, reduceMotion, signal, Text, token, untracked, View, type JSX, type TextStyle, type ViewStyle } from 'nsh';
import { Button, Input, Radio, RadioGroup, type InputProps, type SelectItem } from 'nsh/base';
import { NativeSelect as Select } from './native-select';
import { t } from './i18n';
import { app, captureHostOperation, captureHostRequest, epoch } from './state';
import { createSettingsTransaction } from './settings-protocol';
import { nativeAppearance, nativeChatTextStyle, nativeDensity } from './appearance';
import { Icon } from './Icon';
import { NativeToast, type ToastMessage } from './error-notice';
import { navigationIconActionClass } from './navigation-actions';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import type { Theme } from '../ui/src/types/theme';

// Fixed iOS gray fill shared with the segmented track; the themed card color can equal `secondary`.
const settingsActionFill = 'bg-[rgb(120_120_128)]/14 dark:bg-[rgb(118_118_128)]/28 active:opacity-70';
export const settingsAction = `min-h-10 px-4 py-2 rounded-full ${settingsActionFill} disabled:opacity-40 items-center justify-center`;
export const settingsActionCompact = `min-h-9 px-3.5 py-1.5 rounded-full ${settingsActionFill} disabled:opacity-40 items-center justify-center`;

const lifecycleActive = () => typeof lifecycle === 'function' ? lifecycle() === 'active' : true;

export function SettingsConfirmButton(props: { label: string; onPress: () => void; disabled?: boolean; testID?: string; icon?: 'check' | 'refresh'; inNavigationBar?: boolean; status?: 'saving' | 'saved'; active?: boolean }) {
  // In-page saves match the navigation bar's round Liquid Glass button on iOS 26; the bar supplies its own glass.
  const contentGlass = () => !props.inNavigationBar && platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  return <Button testID={props.testID} accessibilityLabel={props.status === 'saving' ? t('filesView.editor.saving') : props.status === 'saved' ? t('filesView.editor.saved') : props.label}
    disabled={props.disabled || props.status === 'saving'} onPress={props.onPress}
    style={{ ...(contentGlass() ? { glassEffect: 'regular' as const } : {}), ...(props.status ? { opacity: 1 } : {}) }}
    class={contentGlass() ? 'size-10 shrink-0 items-center justify-center rounded-full p-0 disabled:opacity-40' : navigationIconActionClass(props.inNavigationBar ? 'navigation' : 'sheet')}>
    <If when={props.status === 'saving'} else={<Icon name={props.status === 'saved' ? 'check' : props.icon ?? 'check'} size={20}
      color={props.status === 'saved' ? token('success') : undefined} />}>
      <View class={props.active !== false && lifecycleActive() && !reduceMotion() ? 'animate-spin' : undefined} style={{ width: 20, height: 20 }}><Icon name="loader-4" size={20} /></View>
    </If>
  </Button>;
}

export function SettingsEditorSheetHeader(props: { title: string; onClose: () => void; closeDisabled?: boolean; closeTestID?: string; actions?: JSX.Element }) {
  return <View class="flex-row items-center" style={{ paddingHorizontal: nativeDensity().settings.page.paddingHorizontal, minHeight: 48 }}>
    <Button testID={props.closeTestID} accessibilityLabel={t('mobile.surface.closeAria')} disabled={props.closeDisabled} onPress={props.onClose}
      class="size-10 shrink-0 items-center justify-center rounded-full bg-secondary active:bg-accent disabled:opacity-40"><Icon name="close" size={20} /></Button>
    <Text class="flex-1 min-w-0 text-center text-foreground font-semibold" style={{ numberOfLines: 1 }}>{props.title}</Text>
    <View class="min-w-10 flex-row justify-end items-center gap-1">{props.actions}</View>
  </View>;
}

export function SettingsSheetLoading(props: { active?: boolean } = {}) {
  return <View testID="settings-sheet-loading" role="progressbar" accessibilityLabel={t('common.loading')}
    style={{ pointerEvents: 'none' }} class="absolute inset-0 items-center justify-center">
    <View class={props.active !== false && lifecycleActive() && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" size={18} color={token('muted-foreground')} /></View>
  </View>;
}

/** Read again after a pull without asking the scroll view to reserve a refresh inset. */
export function settingsPullToRefresh(refresh: () => void) {
  return (event: { offset: { y: number } }) => { if (event.offset.y < -56) refresh(); };
}

export type SettingsHeaderRegistration = (render: () => JSX.Element) => () => void;

export type SettingsPalette = {
  canvas: string;
  card: string;
  cardBorder: string;
  androidCardBorder: string;
  divider: string;
  groupLabel: string;
  label: string;
  secondaryLabel: string;
  value: string;
  chevron: string;
  rowHover: string;
  onlineBg: string;
  onlineText: string;
  onlineDot: string;
  offlineBg: string;
  offlineText: string;
  offlineDot: string;
  accent: string;
  badgeDot: string;
  switchTrack: string;
  switchThumb: string;
  searchFill: string;
  androidSearchFill: string;
  searchBorder: string;
  inset: string;
  insetLine: string;
  accentLine: string;
};

export type SettingsPaletteTokenInput = {
  background?: string;
  foreground?: string;
  card?: string;
  muted?: string;
  mutedForeground?: string;
};

function parseHexColor(color: string | undefined): readonly [number, number, number, number] | null {
  if (typeof color !== 'string') return null;
  const trimmed = color.trim();
  if (!/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(trimmed)) return null;
  const raw = trimmed.slice(1);
  const full = raw.length <= 4 ? [...raw].map(char => char + char).join('') : raw;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
    full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1,
  ];
}

function toHexColor(r: number, g: number, b: number, a = 1): string {
  const clamp = (value: number, max: number) => Math.round(Math.max(0, Math.min(max, value)));
  return '#' + [clamp(r, 255), clamp(g, 255), clamp(b, 255), clamp(a * 255, 255)]
    .map(value => value.toString(16).padStart(2, '0'))
    .join('');
}

function opaqueHexColor(color: string | undefined, fallback: string): string {
  const parsed = parseHexColor(color) ?? parseHexColor(fallback) ?? [128, 128, 128, 1];
  return toHexColor(parsed[0], parsed[1], parsed[2], 1);
}

function compositeOverColor(foreground: string | undefined, background: string, fallback: string): string {
  const fg = parseHexColor(foreground) ?? parseHexColor(fallback) ?? [128, 128, 128, 1];
  const bg = parseHexColor(background) ?? [0, 0, 0, 1];
  const alpha = fg[3];
  if (alpha >= 0.999) return toHexColor(fg[0], fg[1], fg[2], 1);
  return toHexColor(
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
    1,
  );
}

function colorWithAlpha(color: string, alpha: number): string {
  const parsed = parseHexColor(color) ?? [128, 128, 128, 1];
  return toHexColor(parsed[0], parsed[1], parsed[2], Math.max(0, Math.min(1, parsed[3] * alpha)));
}

function mixOpaqueColors(baseColor: string, mixColor: string, mixWeight: number): string {
  const a = parseHexColor(baseColor) ?? [0, 0, 0, 1];
  const b = parseHexColor(mixColor) ?? [255, 255, 255, 1];
  const weight = Math.max(0, Math.min(1, mixWeight));
  return toHexColor(
    a[0] * (1 - weight) + b[0] * weight,
    a[1] * (1 - weight) + b[1] * weight,
    a[2] * (1 - weight) + b[2] * weight,
    1,
  );
}

function colorLuma(color: string): number {
  const [r, g, b] = parseHexColor(color) ?? [128, 128, 128, 1];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function deriveSettingsCardColor(
  canvas: string,
  candidates: readonly (string | undefined)[],
  foreground: string,
  dark: boolean,
): string {
  const bgLuma = colorLuma(canvas);
  const valid = candidates
    .map(color => (parseHexColor(color) ? compositeOverColor(color, canvas, canvas) : null))
    .filter((color): color is string => !!color);

  if (dark) {
    const lighter = valid
      .map(color => ({ color, delta: colorLuma(color) - bgLuma }))
      .filter(entry => entry.delta >= 6)
      .sort((a, b) => Math.abs(a.delta - 16) - Math.abs(b.delta - 16));
    if (lighter.length > 0) {
      const pick = lighter[0];
      if (pick.delta > 30) return mixOpaqueColors(canvas, pick.color, 22 / pick.delta);
      if (pick.delta < 10) return mixOpaqueColors(pick.color, foreground, 0.035);
      return pick.color;
    }
    const base = valid[0] && colorLuma(valid[0]) >= bgLuma ? valid[0] : canvas;
    return mixOpaqueColors(base, foreground, 0.065);
  }

  if (bgLuma >= 246) {
    const darker = valid
      .map(color => ({ color, delta: bgLuma - colorLuma(color) }))
      .filter(entry => entry.delta >= 5)
      .sort((a, b) => Math.abs(a.delta - 11) - Math.abs(b.delta - 11));
    if (darker.length > 0) {
      const pick = darker[0];
      if (pick.delta > 22) return mixOpaqueColors(canvas, pick.color, 14 / pick.delta);
      return pick.color;
    }
    return mixOpaqueColors(canvas, foreground, 0.045);
  }

  const elevated = valid[0];
  if (elevated && colorLuma(elevated) - bgLuma >= 5) return elevated;
  const liftWeight = Math.min(0.68, Math.max(0.45, 255 - bgLuma > 20 ? 0.58 : 0.68));
  return mixOpaqueColors(canvas, '#ffffff', liftWeight);
}

/**
 * Resolves Settings surfaces from the active Yuri theme and keeps the inset-grouped controls' colors.
 */
export function resolveSettingsPalette(input: {
  dark: boolean;
  theme?: Theme | null;
  tokens?: SettingsPaletteTokenInput;
}): SettingsPalette {
  const { dark, theme, tokens = {} } = input;
  const surface = theme?.colors.surface;

  const canvas = opaqueHexColor(
    surface?.background ?? tokens.background,
    dark ? '#121212' : '#f8f8f8',
  );
  const rawForeground = surface?.elevatedForeground ?? surface?.foreground ?? tokens.foreground;
  const roughForeground = opaqueHexColor(rawForeground, dark ? '#f1ece8' : '#212121');

  const card = deriveSettingsCardColor(
    canvas,
    [surface?.elevated ?? tokens.card, surface?.subtle, surface?.muted ?? tokens.muted],
    roughForeground,
    dark,
  );
  const label = compositeOverColor(rawForeground, card, dark ? '#f1ece8' : '#212121');

  const rawMuted = surface?.mutedForeground ?? tokens.mutedForeground;
  let muted = compositeOverColor(rawMuted, card, dark ? '#98989d' : '#6e6e73');
  if (Math.abs(colorLuma(muted) - colorLuma(card)) < 52) muted = mixOpaqueColors(muted, label, 0.35);

  return {
    canvas,
    card,
    cardBorder: colorWithAlpha(label, dark ? 0.09 : 0.07),
    androidCardBorder: colorWithAlpha(label, dark ? 0.1 : 0.09),
    divider: colorWithAlpha(label, 0.1),
    groupLabel: muted,
    label,
    secondaryLabel: muted,
    value: muted,
    chevron: colorWithAlpha(muted, dark ? 0.58 : 0.52),
    rowHover: dark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.025)',
    onlineBg: dark ? 'rgba(48, 209, 88, 0.16)' : 'rgba(52, 199, 89, 0.13)',
    onlineText: dark ? '#30D158' : '#1E8E3E',
    onlineDot: '#30D158',
    offlineBg: dark ? 'rgba(255, 159, 10, 0.18)' : 'rgba(255, 149, 0, 0.14)',
    offlineText: dark ? '#FF9F0A' : '#B25E00',
    offlineDot: dark ? '#FF9F0A' : '#FF9500',
    accent: dark ? '#0A84FF' : '#007AFF',
    badgeDot: dark ? '#FF453A' : '#FF3B30',
    switchTrack: dark ? 'rgba(0, 0, 0, 0.34)' : 'rgba(120, 120, 128, 0.14)',
    switchThumb: dark ? 'rgba(255, 255, 255, 0.18)' : '#FFFFFF',
    searchFill: dark ? 'rgba(44, 44, 46, 0.80)' : 'rgba(255, 255, 255, 0.78)',
    androidSearchFill: dark ? '#1C1C1E' : '#FFFFFF',
    searchBorder: dark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(60, 60, 67, 0.10)',
    inset: dark ? 'rgba(118, 118, 128, 0.20)' : 'rgba(120, 120, 128, 0.08)',
    insetLine: dark ? 'rgba(235, 235, 245, 0.22)' : 'rgba(60, 60, 67, 0.20)',
    accentLine: dark ? 'rgba(10, 132, 255, 0.55)' : 'rgba(0, 122, 255, 0.42)',
  };
}

function readSemanticToken(name: string): string | undefined {
  try {
    const value = token(name as Parameters<typeof token>[0]);
    return typeof value === 'string' && value.trim() ? value : undefined;
  } catch {
    return undefined;
  }
}

function readDarkScheme(): boolean {
  try {
    return typeof colorScheme === 'function' ? colorScheme() === 'dark' : false;
  } catch {
    return false;
  }
}

export function settingsPalette(dark = readDarkScheme()): SettingsPalette {
  const variant = dark ? 'dark' : 'light';
  const webTheme = nativeAppearance?.current?.()?.webTheme?.[variant];
  const systemDark = readDarkScheme();
  // Use live semantic tokens only when the requested scheme matches the active colorScheme;
  // otherwise resolve directly from the requested variant's theme or fallback defaults.
  const tokens = dark === systemDark
    ? {
      background: readSemanticToken('background'),
      foreground: readSemanticToken('foreground'),
      card: readSemanticToken('card'),
      muted: readSemanticToken('muted'),
      mutedForeground: readSemanticToken('muted-foreground'),
    }
    : undefined;
  return resolveSettingsPalette({ dark, theme: webTheme, tokens });
}

export function settingsCanvasStyle(dark = readDarkScheme()): ViewStyle {
  return { backgroundColor: settingsPalette(dark).canvas };
}

export function settingsCardStyle(radius?: number): ViewStyle {
  const dark = readDarkScheme();
  const palette = settingsPalette(dark);
  const { groupMaterial } = nativeDensity().settings;
  return {
    borderRadius: radius ?? groupMaterial.borderRadius,
    borderWidth: groupMaterial.borderWidth,
    backgroundColor: palette.card,
    borderColor: platform.os === 'android' ? palette.androidCardBorder : palette.cardBorder,
    ...(platform.os === 'android'
      ? {}
      : {
        borderCurve: 'continuous' as const,
        boxShadow: dark ? 'inset 0 0.5px 0 rgba(255, 255, 255, 0.07)' : '0 1px 2px rgba(0, 0, 0, 0.028)',
      }),
  };
}

export function settingsSearchSurfaceStyle(focused: boolean): ViewStyle {
  const dark = readDarkScheme();
  const palette = settingsPalette(dark);
  return {
    height: 44,
    borderRadius: 22,
    paddingHorizontal: 14,
    gap: 8,
    borderWidth: 0.5,
    backgroundColor: platform.os === 'android' ? palette.androidSearchFill : palette.searchFill,
    borderColor: palette.searchBorder,
    ...(platform.os === 'android'
      ? {}
      : {
        borderCurve: 'continuous' as const,
        backdropFilter: 'blur(20px) saturate(180%)',
        boxShadow: dark
          ? 'inset 0 1px 0 rgba(255, 255, 255, 0.14)'
          : 'inset 0 1px 0 rgba(255, 255, 255, 0.92), 0 4px 14px -4px rgba(0, 0, 0, 0.06)',
      }),
    ...(focused ? { outlineColor: token('ring'), outlineWidth: 2 } : {}),
  };
}

/** iOS 26 gradient squircle tile palette for every Settings destination. */
export const SETTINGS_ICON_TONES: Readonly<Record<string, readonly [string, string]>> = {
  instances: ['#3498FF', '#007AFF'],
  'usage-insights': ['#34C759', '#1FA849'],
  appearance: ['#6366F1', '#4F46E5'],
  chat: ['#38BDF8', '#0284C7'],
  notifications: ['#FF5E57', '#FF3B30'],
  sessions: ['#2DD4BF', '#0D9488'],
  'archived-sessions': ['#94A3B8', '#64748B'],
  'summary-ai': ['#A855F7', '#7E22CE'],
  projects: ['#3B82F6', '#1D4ED8'],
  git: ['#FB923C', '#EA580C'],
  providers: ['#06B6D4', '#0284C7'],
  agents: ['#8B5CF6', '#6D28D9'],
  assistants: ['#60A5FA', '#2563EB'],
  behavior: ['#F43F5E', '#E11D48'],
  commands: ['#475569', '#1E293B'],
  mcp: ['#10B981', '#059669'],
  plugins: ['#F59E0B', '#D97706'],
  'magic-prompts': ['#EC4899', '#BE185D'],
  'skills.installed': ['#EAB308', '#CA8A04'],
  usage: ['#22C55E', '#15803D'],
  voice: ['#F43F5E', '#DC2626'],
  about: ['#64748B', '#475569'],
};

export function SettingsIconTile(props: {
  icon: Parameters<typeof Icon>[0]['name'];
  gradient: readonly [string, string];
  size?: number;
  iconSize?: number;
  radius?: number;
  statusDotColor?: string;
}) {
  const tileSize = () => props.size ?? 30;
  const radius = () => props.radius ?? 8.5;
  const iconSize = () => props.iconSize ?? 16;
  const dark = () => readDarkScheme();
  const tileStyle = (): ViewStyle => ({
    width: tileSize(),
    height: tileSize(),
    borderRadius: radius(),
    backgroundColor: props.gradient[1],
    backgroundImage: `linear-gradient(180deg, ${props.gradient[0]} 0%, ${props.gradient[1]} 100%)`,
    ...(platform.os === 'android'
      ? {}
      : {
        borderCurve: 'continuous' as const,
        boxShadow: dark()
          ? 'inset 0 0.75px 0.5px rgba(255, 255, 255, 0.34), 0 1px 2px rgba(0, 0, 0, 0.35)'
          : 'inset 0 0.75px 0.5px rgba(255, 255, 255, 0.45), 0 1px 2px rgba(0, 0, 0, 0.10)',
      }),
  });
  return <View accessible={false} class="shrink-0 items-center justify-center relative" style={tileStyle()}>
    <Icon name={props.icon} size={iconSize()} color="#FFFFFF" strokeWidth={2.05} />
    <If when={!!props.statusDotColor}>{() => (
      <View accessible={false} style={{
        position: 'absolute', right: -2, bottom: -2, width: 14, height: 14, borderRadius: 7,
        backgroundColor: props.statusDotColor,
        borderWidth: 2.5, borderColor: settingsPalette(dark()).card,
      }} />
    )}</If>
  </View>;
}

export function createSettingsHeader() {
  const actions = signal<(() => JSX.Element) | null>(null);
  const register: SettingsHeaderRegistration = render => {
    actions.set(render);
    return () => { if (untracked(actions) === render) actions.set(null); };
  };
  return {
    register,
    render: () => actions()?.(),
    canvasStyle: () => settingsCanvasStyle(),
    fadeColor: () => settingsPalette().canvas,
  };
}

export function SettingsPageActions(props: { register?: SettingsHeaderRegistration; children: JSX.Element }) {
  const register = props.register;
  if (!register) return <SettingsActionHeader actions={props.children} />;
  cleanup(register(() => props.children));
  return <></>;
}

export function settingsPageContent(bottomInset = 0) {
  const page = nativeDensity().settings.page;
  const headerTop = androidNavigationHeaderTopInset();
  return { ...page, paddingTop: page.paddingTop + headerTop, paddingBottom: page.paddingBottom + bottomInset };
}

// NSH's resolved color tokens are #rrggbbaa. CSS's sRGB mix premultiplies alpha;
// the transparent case is also used by the Web card border and row dividers.
function settingsMix(foreground: string, weight: number, background = '#00000000') {
  function channel(color: string, offset: number) { return parseInt(color.slice(offset, offset + 2), 16); }
  const a = (foreground.length === 9 ? channel(foreground, 7) : 255) * weight;
  const b = (background.length === 9 ? channel(background, 7) : 255) * (1 - weight);
  const alpha = a + b;
  const channels = [1, 3, 5].map(offset => alpha ? (a * channel(foreground, offset) + b * channel(background, offset)) / alpha : 0);
  return '#' + [...channels, alpha].map(value => Math.round(value).toString(16).padStart(2, '0')).join('');
}

function settingsBorder(divider = false) {
  const dark = colorScheme() === 'dark';
  return settingsMix(token('foreground'), divider ? (dark ? .02 : .06) : (dark ? .03 : .08));
}

function settingsInteraction() {
  return nativeAppearance.current()?.webTheme?.[colorScheme()].colors.interactive.hover ?? token('accent');
}

export function settingsType(role: 'section' | 'label' | 'helper', label?: string): TextStyle {
  const { fontFamily, fontSize } = nativeChatTextStyle('uiLabel');
  if (role === 'label') return { fontFamily, fontSize, lineHeight: 22, fontWeight: '400' };
  if (role === 'section') {
    const latin = !!label && /^[\p{Script=Latin}\p{Number}\p{Punctuation}\p{Separator}]+$/u.test(label);
    return { fontFamily, fontSize: latin ? 13 : 12.5, lineHeight: 16, fontWeight: '600' };
  }
  return { fontFamily, fontSize: 12, lineHeight: 16, fontWeight: '400' };
}

type SettingsGroupProps = { children?: JSX.Element; testID?: string; label?: string; description?: string; actions?: JSX.Element };

/** A non-sticky action header inside the owning editor's Scroll. */
export function SettingsActionHeader(props: { children?: JSX.Element; actions: JSX.Element; section?: boolean; testID?: string }) {
  return <View testID={props.testID} class="flex-row items-center justify-between" style={{
    ...nativeDensity().settings.actionHeader,
    ...(props.section ? { paddingVertical: 0 } : {}),
  }}>
    <View class="flex-1 min-w-0">{props.children}</View>
    <View class="flex-row flex-wrap items-center justify-end" style={nativeDensity().settings.actionCluster}>{props.actions}</View>
  </View>;
}

export function SettingsGroup(props: SettingsGroupProps) {
  const label = () => <If when={!!props.label}><Text style={{ ...nativeDensity().settings.groupCaption, ...settingsType('section', props.label), color: settingsPalette().groupLabel }}>{props.label}</Text></If>;
  return <View testID={props.testID} class="flex-col min-w-0" style={nativeDensity().settings.group}>
    <If when={!!props.actions} else={label}><SettingsActionHeader section actions={props.actions}>{label()}</SettingsActionHeader></If>
    <View class="flex-col min-w-0 overflow-hidden" style={settingsCardStyle()}>{props.children}</View>
    <If when={!!props.description}><Text style={{ ...nativeDensity().settings.groupCaption, ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{props.description}</Text></If>
  </View>;
}

type SettingsRowProps = {
  label?: string;
  description?: string;
  children?: JSX.Element;
  footer?: JSX.Element;
  layout?: 'inline' | 'stacked' | 'flush';
  separated?: boolean;
  dividerInset?: number;
  testID?: string;
};

/** Padding, copy/value layout and the optional inter-row divider belong here. */
export function SettingsRow(props: SettingsRowProps & {
  onLabelPress?: () => void;
  labelDisabled?: boolean;
  labelPressed?: boolean;
  accessibilityLabel?: string;
}) {
  const flush = () => props.layout === 'flush';
  const inline = () => !props.layout || props.layout === 'inline';
  const rowStyle = () => {
    const { row } = nativeDensity().settings;
    return flush() ? {} : row;
  };
  const separatorStyle = (): ViewStyle => ({
    position: 'absolute',
    top: 0,
    left: props.dividerInset ?? nativeDensity().settings.dividerInset,
    right: 0,
    height: nativeDensity().settings.dividerWidth,
    backgroundColor: settingsPalette().divider,
    pointerEvents: 'none',
  });
  const copy = () => <View class="flex-col min-w-0" style={nativeDensity().settings.rowCopy}>
    <If when={!!props.label}><Text style={{ ...settingsType('label'), color: settingsPalette().label }}>{props.label}</Text></If>
    <If when={!!props.description}><Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{props.description}</Text></If>
  </View>;
  return <View testID={props.testID} class="flex-col min-w-0 relative" style={rowStyle()}>
    <If when={!!props.separated}><View accessible={false} style={separatorStyle()} /></If>
    <View class={inline() ? 'flex-row items-center min-w-0' : 'flex-col min-w-0'} style={inline() ? nativeDensity().settings.rowColumns : nativeDensity().settings.rowValue}>
      <If when={!!props.label || !!props.description}>
        <View class={inline() ? 'flex-1 min-w-0' : 'min-w-0'}>
          <If when={!!props.onLabelPress} else={copy}>
            <View role="button" accessible accessibilityLabel={props.accessibilityLabel ?? props.label} accessibilityDescription={props.description}
              accessibilityState={{ pressed: props.labelPressed, disabled: props.labelDisabled }} disabled={props.labelDisabled} onPress={() => props.onLabelPress?.()}>
              {copy()}
            </View>
          </If>
        </View>
      </If>
      <View class={inline() ? 'shrink min-w-0' : 'flex-col min-w-0'}
        style={inline() ? (props.label || props.description) ? { maxWidth: '60%' } : { flex: 1 } : undefined}>
        <View class={inline() ? ((props.label || props.description) ? 'flex-row items-center justify-end min-w-0' : 'flex-row flex-wrap items-center justify-end min-w-0') : 'flex-col min-w-0'} style={inline() ? {
          ...nativeDensity().settings.rowValue, ...((props.label || props.description) ? { maxWidth: nativeDensity().settings.rowValueLimit } : {}),
        } : undefined}>{props.children}</View>
      </View>
    </View>
    {props.footer}
  </View>;
}

export function SettingsField(props: SettingsRowProps & { descriptionPlacement?: 'inside' | 'outside' }) {
  return <SettingsGroup description={props.descriptionPlacement === 'outside' ? props.description : undefined}>
    <SettingsRow label={props.label} description={props.descriptionPlacement === 'outside' ? undefined : props.description}
      footer={props.footer} layout={props.layout} testID={props.testID}>{props.children}</SettingsRow>
  </SettingsGroup>;
}

/** Full-width iOS inset-grouped action row for page-level actions inside a SettingsGroup card. */
export function SettingsActionRow(props: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  tone?: 'default' | 'accent' | 'destructive';
  separated?: boolean;
  testID?: string;
  accessibilityLabel?: string;
}) {
  const color = () => {
    const palette = settingsPalette();
    if (props.tone === 'destructive') return palette.badgeDot;
    if (props.tone === 'accent') return palette.accent;
    return palette.label;
  };
  return <SettingsRow layout="flush" separated={props.separated} dividerInset={0}>
    <Button testID={props.testID} accessibilityLabel={props.accessibilityLabel ?? props.label}
      disabled={props.disabled} onPress={props.onPress}
      class="flex-row items-center justify-center active:bg-accent disabled:opacity-40"
      style={nativeDensity().settings.row}>
      <Text class="text-center" style={{ ...settingsType('label'), fontWeight: '500', color: color() }}>{props.label}</Text>
    </Button>
  </SettingsRow>;
}

export function SettingsValue(props: { children?: JSX.Element; numeric?: boolean }) {
  return <Text class="shrink min-w-0" style={{ ...settingsType('label'), color: settingsPalette().value, textAlign: 'right', fontVariant: props.numeric ? ['tabular-nums'] : undefined }}>{props.children}</Text>;
}

/** Controlled editor; no value coercion, write or document lifecycle here. */
export function SettingsTextInput(props: Omit<InputProps, 'class' | 'style' | 'onChange'> & { onChange: (value: string) => void; inputStyle?: TextStyle; bordered?: boolean; fullWidth?: boolean }) {
  const appearance = () => ({
    ...settingsType('label'),
    ...(props.multiline ? nativeDensity().settings.multiline : nativeDensity().settings.control),
    width: props.multiline || props.fullWidth ? '100%' as const : nativeDensity().settings.inputWidth,
    maxWidth: '100%' as const,
    textAlign: props.multiline ? 'left' as const : 'right' as const,
    ...(props.multiline ? { textAlignVertical: 'top' as const } : {}),
    borderWidth: 1,
    borderColor: (props.bordered ?? (!props.multiline && !!props.placeholder && !props.value)) ? settingsBorder() : 'transparent',
    ...props.inputStyle,
  });
  // Keep reactive props on the actual Input; unwrap only the shared presentation options.
  return <Input {...props} class="shrink min-w-0 bg-transparent text-foreground android:placeholder:text-foreground/70"
    style={appearance()} focusStyle={props.disabled ? undefined : { backgroundColor: settingsInteraction() }}
    hoverStyle={props.disabled ? undefined : { backgroundColor: settingsInteraction() }}
    onChange={event => props.onChange(event.value)} />;
}

export function SettingsSelect(props: { label: string; value: string; items: SelectItem[]; onChange: (value: string) => void; disabled?: boolean; searchable?: boolean; testID?: string }) {
  const open = signal(false);
  const interaction = () => props.disabled ? undefined : { backgroundColor: settingsPalette().rowHover, borderRadius: nativeDensity().settings.control.borderRadius };
  return <Select value={props.value} items={props.items} disabled={props.disabled} searchable={props.searchable}
    testID={props.testID} accessibilityLabel={props.label} searchAccessibilityLabel={props.label} searchPlaceholder={props.label}
    class="shrink min-w-0" popupStyle={settingsCanvasStyle()} onOpenChange={event => open.set(event.open)}
    focusStyle={interaction()} hoverStyle={interaction()}
    onChange={event => { if (event.value != null) props.onChange(event.value); }}
    trigger={<View class="flex-row items-center justify-end min-w-0" style={{
      ...nativeDensity().settings.control, borderWidth: 1, borderColor: 'transparent',
      backgroundColor: open() && !props.disabled ? settingsPalette().rowHover : 'transparent',
    }}>
      <Text class="shrink min-w-0" style={{ ...settingsType('label'), color: settingsPalette().value, numberOfLines: 1 }}>{props.items.find(item => item.value === props.value)?.title ?? (props.value || props.label)}</Text>
      <Icon name="arrow-right-s" size={14} color={settingsPalette().chevron} />
    </View>} />;
}

/** One segmented material for every Settings choice: recessed track plus a raised thumb on the selected option.
 * `fill` stretches the track across its row and shares the width equally between options. */
export function settingsSegmentedTrack(options: { fill?: boolean; disabled?: boolean } = {}): ViewStyle {
  const dark = readDarkScheme();
  return {
    ...nativeDensity().settings.switchTrack,
    backgroundColor: settingsPalette(dark).switchTrack,
    borderWidth: 0.5,
    borderColor: dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
    opacity: options.disabled ? .5 : 1,
    ...(options.fill ? { alignSelf: 'stretch' as const } : {}),
  };
}

export function settingsSegmentedOption(selected: boolean, options: { fill?: boolean } = {}): ViewStyle {
  const dark = readDarkScheme();
  const os = platform?.os;
  return {
    ...nativeDensity().settings.switchOption,
    borderWidth: 0.5,
    borderColor: 'transparent',
    ...(options.fill ? { flexGrow: 1, flexBasis: 0, minWidth: 0 } : {}),
    ...(selected ? {
      backgroundColor: settingsPalette(dark).switchThumb,
      borderColor: dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.06)',
      ...(dark ? { borderTopColor: 'rgba(255, 255, 255, 0.24)' } : {}),
      ...(os === 'android'
        ? (dark
          ? {
            borderBottomColor: 'rgba(0, 0, 0, 0.38)',
            backgroundImage: 'linear-gradient(to bottom, rgba(255, 255, 255, 0.06), transparent)',
          }
          : { borderBottomColor: 'rgba(0, 0, 0, 0.14)' })
        : { boxShadow: [{ x: 0, y: 1, blur: dark ? 3 : 2, color: dark ? '#00000080' : '#00000018' }] }),
    } : {}),
  };
}

export function settingsSegmentedText(selected: boolean): TextStyle {
  const dark = readDarkScheme();
  const color = selected ? (dark ? '#F5F5F7' : '#1C1C1E') : (dark ? '#98989D' : '#6E6E73');
  return { ...settingsType('label'), fontWeight: selected ? '600' : '400', color, textAlign: 'center' };
}

/** Trailing iOS selection mark for option cards: filled accent disc with a check, or an empty hairline ring. */
export function SettingsSelectionMark(props: { selected: boolean }) {
  const palette = () => settingsPalette();
  return <View accessible={false} class="shrink-0 items-center justify-center" style={{
    width: 22, height: 22, borderRadius: 11,
    borderWidth: props.selected ? 0 : 1.5, borderColor: palette().chevron,
    backgroundColor: props.selected ? palette().accent : 'transparent',
  }}>
    <If when={props.selected}><Icon name="check" size={14} color="#FFFFFF" strokeWidth={2.6} /></If>
  </View>;
}

/** Trailing check of a single-choice list row; an empty slot keeps the label column steady. */
export function SettingsCheckMark(props: { selected: boolean }) {
  return <View accessible={false} class="shrink-0 items-center justify-center" style={{ width: 20, height: 20 }}>
    <If when={props.selected}><Icon name="check" size={18} color={settingsPalette().accent} strokeWidth={2.4} /></If>
  </View>;
}

type SettingsSwitchProps = { checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean; accessibilityLabel: string; testID?: string };
const settingsSwitchOptions = [false, true] as const;

/** Accessible two-choice Boolean control, with native roving focus outside UIKit. */
export function SettingsSwitch(props: SettingsSwitchProps) {
  const selected = (value: boolean) => value === props.checked;
  const select = (value: boolean) => { if (!props.disabled && !selected(value)) props.onChange(value); };
  const track = () => settingsSegmentedTrack({ disabled: props.disabled });
  const option = (value: boolean) => settingsSegmentedOption(selected(value));
  const label = (value: boolean) => t(value ? 'settings.switch.on' : 'settings.switch.off');
  const id = (value: boolean) => props.testID ? `${props.testID}-${value ? 'on' : 'off'}` : undefined;
  const text = (value: boolean) => settingsSegmentedText(selected(value));
  if (platform.os === 'ios') {
    // A named RadioGroup mounts as one AX element in UIKit. Keep a semantic
    // container and make each radio's painted frame its own press/AX target.
    return <View testID={props.testID} role="group" accessible={false} accessibilityLabel={props.accessibilityLabel}
      class="flex-row shrink min-w-0" style={track()}>
      <Each of={settingsSwitchOptions}>{value => <View testID={id(value())} role="radio" accessible accessibilityLabel={label(value())}
        accessibilityState={{ checked: selected(value()), selected: selected(value()) }} disabled={props.disabled}
        class="flex-1 items-center justify-center" style={{ ...option(value()), pointerEvents: 'box-only' }}
        onPress={() => select(value())}>
        <Text accessibilityElementsHidden class="text-center" style={text(value())}>{label(value())}</Text>
      </View>}</Each>
    </View>;
  }
  return <RadioGroup testID={props.testID} accessibilityLabel={props.accessibilityLabel} class="flex-row shrink min-w-0"
    style={track()}>
    <Each of={settingsSwitchOptions}>{value => <Radio
      testID={id(value())}
      accessibilityLabel={label(value())}
      checked={selected(value())} disabled={props.disabled}
      class="flex-1 items-center justify-center"
      style={option(value())}
      focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('ring') }}
      onChange={() => select(value())}>
      <Text class="text-center" style={text(value())}>{label(value())}</Text>
    </Radio>}</Each>
  </RadioGroup>;
}

export function SettingsToggleRow(props: Omit<SettingsSwitchProps, 'accessibilityLabel'> & { label: string; accessibilityLabel?: string; description?: string; separated?: boolean }) {
  return <SettingsRow label={props.label} description={props.description} separated={props.separated}
    accessibilityLabel={props.accessibilityLabel} labelDisabled={props.disabled} labelPressed={props.checked}
    onLabelPress={() => { if (!props.disabled) props.onChange(!props.checked); }}>
    <SettingsSwitch checked={props.checked} onChange={props.onChange} disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label} testID={props.testID} />
  </SettingsRow>;
}
export function settingsLifetime() {
  const generation = epoch(), connection = app.connection()?.id;
  const request = captureHostRequest();
  let alive = true;
  cleanup(() => { alive = false; });
  const current = () => alive && generation === epoch() && connection === app.connection()?.id;
  const busy = signal(false), error = signal(''), notice = signal(''), ready = signal(false);
  const transaction = createSettingsTransaction(request, current);
  async function perform(work: () => Promise<void>) {
    if (busy() || !current()) return;
    busy.set(true); error.set(''); notice.set('');
    try { await work(); } catch (failure) { if (current()) error.set(failure instanceof Error ? failure.message : t('settings.voice.volcengine.saveFailed')); }
    finally { if (current()) busy.set(false); }
  }
  return { busy, error, notice, ready, current, request, transaction, perform };
}
export type SettingsHostOperation = ReturnType<typeof captureHostOperation>;
export type SettingsOperation = Readonly<SettingsHostOperation & { transaction: ReturnType<typeof createSettingsTransaction> }>;

/** Opt-in lane lifetime. Existing constructor request aliases remain fixed; pages
 * using this owner must capture an operation at every asynchronous entry. */
export function settingsOperationLifetime(initial: SettingsHostOperation | null, active: () => boolean) {
  const busy = signal(false), error = signal(''), notice = signal(''), ready = signal(false);
  const operation = signal<SettingsOperation | null>(null);
  let alive = true;
  function retireOperation() { operation.set(null); busy.set(false); }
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
  const current = () => operation()?.current() === true;
  async function perform(work: (captured: SettingsOperation) => Promise<void>, captured = operation()) {
    if (!captured?.current() || busy()) return;
    busy.set(true); error.set(''); notice.set('');
    try { await work(captured); }
    catch (failure) { if (captured.current()) error.set(failure instanceof Error ? failure.message : t('settings.voice.volcengine.saveFailed')); }
    finally { if (operation() === captured) busy.set(false); }
  }
  return { busy, error, notice, ready, current, perform, operation, replaceOperation, retireOperation };
}
/** Persistent editor owner. Only confirmed same-Host authority replaces its lane;
 * the caller keeps form/controller state and captures operation per event. */
export function settingsPageLifetime(active: () => boolean = () => true) {
  const mounted = app.connection();
  const identity = mounted ? [mounted.id, mounted.url, mounted.authorizationID] : null;
  const state = settingsOperationLifetime(captureHostOperation(), active);
  const listeners = new Set<(operation: SettingsOperation | null) => void>();
  let retired = false;
  effect(() => {
    const connection = app.connection(); app.runtimeScope(); epoch();
    const candidate = captureHostOperation(), admitted = candidate.current();
    untracked(() => {
      if (connection && (!identity || connection.id !== identity[0] || connection.url !== identity[1] || connection.authorizationID !== identity[2])) retired = true;
      const previous = state.operation();
      if (retired || !admitted) {
        if (previous) { state.retireOperation(); listeners.forEach(listener => listener(null)); }
        return;
      }
      if (previous && previous.generation === candidate.generation && previous.scope?.hostID === candidate.scope?.hostID && previous.scope?.lease === candidate.scope?.lease) return;
      const next = state.replaceOperation(candidate);
      listeners.forEach(listener => listener(next));
    });
  });
  cleanup(() => listeners.clear());
  return { ...state, identityKey: JSON.stringify(identity), observeOperation(listener: (operation: SettingsOperation | null) => void) {
    listeners.add(listener); return () => listeners.delete(listener);
  } };
}
/** Page outcomes float as a transient toast; Settings pages never reserve an inline error line or a retry row. */
export function SettingsFeedback(props: { state: { error: () => string; notice: () => string }; testID?: string }) {
  const message = settingsToastMessage(() => {
    const error = props.state.error(), notice = props.state.notice();
    return error ? { kind: 'error', title: error } : notice ? { kind: 'success', title: notice } : null;
  });
  return <NativeToast testID={props.testID ?? 'settings-feedback'} message={message()} />;
}

/** A failure reported as a toast; `title` empty hides it. */
export function SettingsErrorToast(props: { testID: string; title: string | null | undefined | false; description?: string }) {
  const message = settingsToastMessage(() => props.title ? { kind: 'error', title: props.title, description: props.description || undefined } : null);
  return <NativeToast testID={props.testID} message={message()} />;
}

// The toast expires by message identity, so an unchanged outcome keeps its object and does not reappear on unrelated page updates.
function settingsToastMessage(read: () => ToastMessage | null) {
  return computed<ToastMessage | null>(previous => {
    const next = read();
    return next && previous && next.kind === previous.kind && next.title === previous.title && next.description === previous.description ? previous : next;
  });
}
