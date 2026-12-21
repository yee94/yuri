import type { Theme } from '../ui/src/types/theme';
import { getDefaultTheme, getThemeById } from '../ui/src/lib/theme/themes';
import { isValidTheme } from '../ui/src/contexts/theme-validation';
import { withBaseTextFloor } from '../ui/src/lib/theme/baseTextColors';
import { UI_FONT_OPTIONS, CODE_FONT_OPTIONS, DEFAULT_UI_FONT, DEFAULT_MONO_FONT } from '../ui/src/lib/fontOptions';
import { MOBILE_SEMANTIC_TYPOGRAPHY, SEMANTIC_TYPOGRAPHY, getTypographyVariable, type SemanticTypographyKey } from '../ui/src/lib/typography';
import { agentAvatarThemeTokens } from '../ui/src/lib/agentAvatarPalette';
import { DEFAULT_FOLLOW_UP_BEHAVIOR, isFollowUpBehavior, normalizeFollowUpBehavior, type FollowUpBehavior } from '../ui/src/lib/followUpBehavior';
import { contextUsageThemeTokens, type ContextUsagePalette } from './context-usage-palette';
import { nativeDiffLayoutPreference, type NativeDiffLayoutPreference } from './chat-changes-layout';
import type { NativeMessageStreamTransport } from './runtime';
import { editorWeekPreference, type EditorWeekPreference } from './features-calendar';
import { nativePadding } from './native-density';
import type { NativeFontState } from './native-font-projection';
import { settingsObject } from './settings-protocol';
import { record as object } from './model';
import baseTheme from './theme.json';

// Structurally matches Web TimeFormatPreference without pulling its React/store type-check graph into NSH.
export type NativeTimeFormatPreference = 'auto' | '12h' | '24h';
export type NativeAppearanceMode = 'light' | 'dark' | 'system';
export type NativeAppearance = {
  mode: NativeAppearanceMode; themeIDs: { light: string; dark: string };
  cssVars: { light: Record<string, string>; dark: Record<string, string> };
  agentAvatarTokens: { light: Readonly<Record<string, string>>; dark: Readonly<Record<string, string>> };
  toolTokens: { light: ReturnType<typeof nativeToolThemeTokens>; dark: ReturnType<typeof nativeToolThemeTokens> };
  contextUsageTokens: { light: ContextUsagePalette; dark: ContextUsagePalette };
  fonts: { ui: string; mono: string; assistantLight: string; assistantDark: string }; fontSize: number; padding?: number;
  /** Device-local projection, never read from or written to Host settings. */
  codeFontSize?: number | null;
  terminalFontSize: number; timeFormatPreference: NativeTimeFormatPreference | null;
  collapsibleUserMessages: boolean | null; chatRenderMode: 'sorted' | 'live'; activityRenderMode: 'collapsed' | 'summary';
  sessionGoalEnabled: boolean | null; showAssistantTps: boolean | null; showTurnChangedFiles: boolean | null;
  collapsibleThinkingBlocks: boolean | null; followUpBehavior: FollowUpBehavior | null;
  wideChatLayoutEnabled?: boolean;
  chatAmbientBackdropEnabled?: boolean;
  diffLayoutPreference: NativeDiffLayoutPreference | null; messageStreamTransport: NativeMessageStreamTransport | null; weekStartPreference: EditorWeekPreference;
  /** Read-only Web projection from this same canonical snapshot. Never sent in
   * appearance.apply; UIKit's semantic palette is not a complete Web theme. */
  webTheme?: { light: Theme; dark: Theme; uiStack: string; monoStack: string };
};
export type AppliedNativeAppearance = NativeAppearance & NativeFontState & { uiFontFamily: string; monoFontFamily: string; assistantFontFamilies: { light: string; dark: string }; unsupportedFonts: string[]; systemColorScheme?: 'light' | 'dark'; sourceHost?: Readonly<AppearanceScope> };
export type AppearanceScope = { hostID: string; generation: number; url: string };

const nonempty = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined;
const enabledPreference = (v: unknown): boolean | null => v === undefined ? true : typeof v === 'boolean' ? v : null;
const isHex = (c: string) => c.trim() === c && /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(c);
const boundedNum = (v: unknown, def: number, min: number, max: number, err: string): number => {
  const n = v === undefined ? def : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) throw new Error(err);
  return n;
};

export function nativeAppearanceModeFromSettings(value: unknown): NativeAppearanceMode {
  const s = object(value);
  return s.useSystemTheme === true ? 'system' : s.themeVariant === 'light' || s.themeVariant === 'dark' ? s.themeVariant : getThemeById(nonempty(s.themeId) ?? '')?.metadata.variant ?? 'system';
}

/** Resolves a built-in theme by id only when its variant matches the requested appearance. */
export function resolveBuiltInNativeTheme(id: string | undefined, variant: 'light' | 'dark'): Theme | undefined {
  const theme = id ? getThemeById(id) : undefined;
  return theme && theme.metadata.variant === variant ? theme : undefined;
}

/** Returns the snapshot's Web theme for `variant` only when its variant matches, otherwise falls back to the configured built-in theme. */
export function nativeWebThemeForVariant(appearance: NativeAppearance | null | undefined, variant: 'light' | 'dark'): Theme | undefined {
  const webTheme = appearance?.webTheme?.[variant];
  if (webTheme && webTheme.metadata?.variant === variant) return webTheme;
  return resolveBuiltInNativeTheme(appearance?.themeIDs?.[variant], variant);
}

const fallbackCssVarsCache = new Map<string, Record<string, string>>();

/** Returns CSS vars matching `variant`, falling back to the variant's configured/default theme when a fixed-mode snapshot carries the opposite variant. */
export function nativeCssVarsForVariant(appearance: NativeAppearance, variant: 'light' | 'dark'): Record<string, string> {
  const webTheme = appearance.webTheme?.[variant];
  if (!webTheme || webTheme.metadata?.variant === variant) return appearance.cssVars[variant];
  const theme = resolveBuiltInNativeTheme(appearance.themeIDs[variant], variant) ?? getDefaultTheme(variant === 'dark');
  const cacheKey = `${variant}:${theme.metadata.id}`;
  let cached = fallbackCssVarsCache.get(cacheKey);
  if (!cached) {
    cached = nativeThemeTokens(withBaseTextFloor(theme));
    fallbackCssVarsCache.set(cacheKey, cached);
  }
  return cached;
}

const DESKTOP_RUNTIME_THEME_BASE = {
  theme: { radius: baseTheme.cssVars.theme.radius },
  light: {
    'toast-fill': baseTheme.cssVars.light['toast-fill'],
    'voice-active-fill': baseTheme.cssVars.light['voice-active-fill'],
  },
  dark: {
    'toast-fill': baseTheme.cssVars.dark['toast-fill'],
    'voice-active-fill': baseTheme.cssVars.dark['voice-active-fill'],
  },
} as const;

/** Builds an NSH `setTheme()` document for desktop so `token()` and Tailwind semantic classes follow the active Host theme. */
export function desktopRuntimeThemeDocument(appearance: AppliedNativeAppearance): {
  cssVars: {
    theme: Record<string, string>;
    light: Record<string, string>;
    dark: Record<string, string>;
  };
} {
  const fonts: Record<string, string> = {};
  if (appearance.uiFontFamily?.trim()) fonts['font-sans'] = appearance.uiFontFamily.trim();
  if (appearance.monoFontFamily?.trim()) fonts['font-mono'] = appearance.monoFontFamily.trim();
  return {
    cssVars: {
      theme: { ...DESKTOP_RUNTIME_THEME_BASE.theme },
      light: { ...DESKTOP_RUNTIME_THEME_BASE.light, ...nativeCssVarsForVariant(appearance, 'light'), ...fonts },
      dark: { ...DESKTOP_RUNTIME_THEME_BASE.dark, ...nativeCssVarsForVariant(appearance, 'dark'), ...fonts },
    },
  };
}

/** Same explicit preference fields written by Web ThemeSystemProvider; never PUT an entire settings snapshot. */
export function nativeAppearanceModePatch(appearance: NativeAppearance, mode: NativeAppearanceMode, systemVariant: 'light' | 'dark') {
  const variant = mode === 'system' ? systemVariant : mode;
  return { useSystemTheme: mode === 'system', themeVariant: variant, themeId: appearance.themeIDs[variant], lightThemeId: appearance.themeIDs.light, darkThemeId: appearance.themeIDs.dark };
}

const hexWithAlpha = (c: string, alpha: number): string => {
  if (!isHex(c)) return c;
  const v = c.slice(1), h = v.length <= 4 ? [...v].map(x => x + x).join('') : v;
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255).toString(16).padStart(2, '0');
  return `#${h.slice(0, 6)}${a}`;
};

/** Same semantic sources as CSSVariableGenerator, with NSH's existing neutral-action tokens. */
export function nativeThemeTokens(theme: Theme): Record<string, string> {
  const { surface: s, interactive: i, status: st, chat: c } = theme.colors;
  const isLight = theme.metadata.variant === 'light';
  // Mirror CSSVariableGenerator light-mode neutral selection (7% foreground tint, ordinary foreground ink)
  // so editor selection colors (e.g. Ayu blue-gray, Cursor #E1E1E1) never leak into light UI hover/selection fills.
  const accent = isLight ? hexWithAlpha(s.foreground, 0.07) : i.selection;
  const accentForeground = isLight ? s.foreground : i.selectionForeground;
  const tokens = {
    background: s.background, foreground: s.foreground, card: s.elevated, 'card-foreground': s.elevatedForeground,
    primary: s.foreground, 'primary-foreground': s.background, secondary: s.muted, 'secondary-foreground': s.foreground,
    muted: s.muted, 'muted-foreground': s.mutedForeground, accent, 'accent-foreground': accentForeground,
    border: i.border, input: i.border, ring: i.focusRing, destructive: st.error, success: st.success,
    'chat-user': c?.userMessageBackground || s.elevated, 'chat-user-foreground': c?.userMessage || s.foreground,
    'chat-assistant': c?.assistantMessageBackground || s.background, 'chat-assistant-foreground': c?.assistantMessage || s.foreground,
  };
  if (Object.values(tokens).some(v => !isHex(v))) throw new Error('Native appearance requires hexadecimal semantic colors');
  return tokens;
}

/** Resolves the transcript's tool palette from the selected theme colors. */
export function nativeToolThemeTokens(theme: Theme) {
  const { surface: s, tools, status, interactive } = theme.colors;
  const rgba = (c: string) => {
    if (!isHex(c)) throw new Error('Native tool appearance requires hexadecimal semantic colors');
    const v = c.slice(1), h = v.length <= 4 ? [...v].map(x => x + x).join('') : v;
    return [0, 2, 4].map(o => parseInt(h.slice(o, o + 2), 16)).concat(h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1);
  };
  const hex = (vals: number[]) => '#' + vals.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
  const title = rgba(tools?.title || s.foreground), muted = rgba(s.mutedForeground), alpha = (title[3] + muted[3]) / 2;
  const mixed = hex([0, 1, 2].map(i => alpha ? (title[i] * title[3] + muted[i] * muted[3]) / (2 * alpha) : 0).concat(alpha * 255));
  const icon = tools?.icon || s.mutedForeground, description = tools?.description || hex(muted.slice(0, 3).concat(0.6 * 255));
  // cssGenerator `--tools-border`, then Web's `opacity-40` on the indent rail (a bar cannot take opacity here: it is a container's border).
  const border = tools?.border || hex(rgba(interactive.border).slice(0, 3).concat(0.3 * 255)), [r, g, b, a] = rgba(border);
  rgba(icon); rgba(description);
  return { icon, title: mixed, description, error: status.error, border, rail: hex([r, g, b, a * 255 * 0.4]), mutedForeground: s.mutedForeground, foreground: s.foreground };
}

let defaultToolTokensCache: { light: ReturnType<typeof nativeToolThemeTokens>; dark: ReturnType<typeof nativeToolThemeTokens> } | undefined;

/** Built-in default theme tool tokens (cursor-dark / carbonfox-light) before a Host snapshot arrives. */
export function defaultNativeToolThemeTokens(variant: 'light' | 'dark'): ReturnType<typeof nativeToolThemeTokens> {
  if (!defaultToolTokensCache) {
    defaultToolTokensCache = {
      light: nativeToolThemeTokens(withBaseTextFloor(getDefaultTheme(false))),
      dark: nativeToolThemeTokens(withBaseTextFloor(getDefaultTheme(true))),
    };
  }
  return defaultToolTokensCache[variant];
}

type ResolvedNativeThemeBundle = Readonly<{
  tokens: Record<string, string>;
  agentTokens: Readonly<Record<string, string>>;
  toolTokens: ReturnType<typeof nativeToolThemeTokens>;
  contextUsageTokens: ContextUsagePalette;
  theme: Theme;
  signature: string;
}>;

const builtInResolvedThemeCache = new Map<string, ResolvedNativeThemeBundle>();
const themeSignatureCache = new WeakMap<Theme, string>();

function cachedThemeSignature(theme: Theme): string {
  const cached = themeSignatureCache.get(theme);
  if (cached !== undefined) return cached;
  const serialized = JSON.stringify(theme);
  themeSignatureCache.set(theme, serialized);
  return serialized;
}

function buildResolvedThemeBundle(resolved: Theme, clone: boolean): ResolvedNativeThemeBundle {
  // Same primary-text brightness floor as Web's ThemeSystemContext/CSS generator.
  const floored = withBaseTextFloor(resolved);
  const agentTokens = agentAvatarThemeTokens(floored.colors);
  if (Object.values(agentTokens).some(c => !isHex(c))) throw new Error('Native Agent appearance requires hexadecimal semantic colors');
  const signature = JSON.stringify(floored);
  const theme: Theme = clone ? (JSON.parse(signature) as Theme) : floored;
  themeSignatureCache.set(theme, signature);
  return Object.freeze({
    tokens: nativeThemeTokens(floored),
    agentTokens,
    toolTokens: nativeToolThemeTokens(floored),
    contextUsageTokens: contextUsageThemeTokens(floored),
    theme,
    signature,
  });
}

function appearanceSignature(appearance: NativeAppearance): string {
  const { webTheme, ...rest } = appearance;
  if (!webTheme) return JSON.stringify(rest);
  return `${JSON.stringify(rest)}\0${webTheme.uiStack}\0${webTheme.monoStack}\0${cachedThemeSignature(webTheme.light)}\0${cachedThemeSignature(webTheme.dark)}`;
}

/** Only a successful Host snapshot may choose defaults; missing themes remain a failure. */
export async function appearanceFromSettings(value: unknown, loadCustom: () => Promise<unknown>): Promise<NativeAppearance> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Host appearance settings');
  const s = object(value), legacyID = nonempty(s.themeId);
  let custom: Theme[] | undefined;
  const lookup = async (id: string) => {
    const builtIn = getThemeById(id); if (builtIn) return { theme: builtIn, builtIn: true };
    if (!custom) {
      const payload = object(await loadCustom());
      if (!Array.isArray(payload.themes) || payload.themes.length > 256) throw new Error('Invalid Host theme catalog');
      custom = payload.themes.filter(isValidTheme);
    }
    const found = custom.find(t => t.metadata.id === id);
    return found ? { theme: found, builtIn: false } : undefined;
  };
  const legacyTheme = legacyID && s.themeVariant === undefined ? (await lookup(legacyID))?.theme : legacyID ? getThemeById(legacyID) : undefined;
  if (legacyID && s.themeVariant === undefined && !legacyTheme) throw new Error('Host selected theme is unavailable in native appearance');
  const variant = s.themeVariant === 'light' || s.themeVariant === 'dark' ? s.themeVariant : legacyTheme?.metadata.variant;
  const mode: NativeAppearanceMode = s.useSystemTheme === true ? 'system' : variant ?? 'system';
  const ids = { light: nonempty(s.lightThemeId) || (variant === 'light' ? legacyID : undefined) || getDefaultTheme(false).metadata.id, dark: nonempty(s.darkThemeId) || (variant === 'dark' ? legacyID : undefined) || getDefaultTheme(true).metadata.id };
  const resolve = async (id: string, expected: 'light' | 'dark'): Promise<ResolvedNativeThemeBundle> => {
    const cachedBuiltIn = builtInResolvedThemeCache.get(id);
    if (cachedBuiltIn) {
      if (cachedBuiltIn.theme.metadata.variant !== expected) throw new Error('Host selected theme is unavailable in native appearance');
      return cachedBuiltIn;
    }
    const found = await lookup(id);
    if (!found || found.theme.metadata.variant !== expected) throw new Error('Host selected theme is unavailable in native appearance');
    const bundle = buildResolvedThemeBundle(found.theme, true);
    if (found.builtIn) builtInResolvedThemeCache.set(id, bundle);
    return bundle;
  };
  // Fixed mode paints both native appearances with the selected palette; system owns two palettes.
  const light = mode === 'dark' ? undefined : await resolve(ids.light, 'light'), dark = mode === 'light' ? undefined : await resolve(ids.dark, 'dark');
  const L = light ?? dark!, D = dark ?? light!;
  const fontOpt = <T extends readonly { id: string; stack: string; source?: { family: string } }[]>(val: unknown, opts: T, fallback: string) => {
    const opt = opts.find(item => item.id === (val ?? fallback));
    if (!opt) throw new Error('Host selected font is unsupported');
    return opt;
  };
  const uiOpt = fontOpt(s.uiFont, UI_FONT_OPTIONS, DEFAULT_UI_FONT), monoOpt = fontOpt(s.monoFont, CODE_FONT_OPTIONS, DEFAULT_MONO_FONT), ui = uiOpt.source?.family || 'system-ui';
  const fontSize = boundedNum(s.fontSize, 100, 50, 200, 'Invalid Host font scale');
  const terminalFontSize = Math.round(boundedNum(s.terminalFontSize, 13, 9, 52, 'Invalid Host terminal font size'));
  // Host settings follow persistence.ts precedence, not the local queue store's `immediate` migration.
  const followUpBehavior = isFollowUpBehavior(s.followUpBehavior) ? s.followUpBehavior : typeof s.queueModeEnabled === 'boolean' ? normalizeFollowUpBehavior(undefined, s.queueModeEnabled) : s.followUpBehavior === undefined && s.queueModeEnabled === undefined ? DEFAULT_FOLLOW_UP_BEHAVIOR : null;
  const rendererFamily = (theme: Theme) => {
    // The renderer's scoped font follows theme config, independently of the user/composer UI font.
    const source = theme.config?.fonts?.sans; if (!source) return ui;
    const first = source.split(',')[0].trim().replace(/^["']|["']$/g, '');
    if (['system-ui', 'sans-serif', '-apple-system', 'BlinkMacSystemFont', 'ui-sans-serif'].includes(first)) return 'system-ui';
    if (['monospace', 'ui-monospace'].includes(first)) return 'monospace';
    if (!/^[a-zA-Z0-9 -]{1,64}$/.test(first) || first.trim() !== first) throw new Error('Host renderer font is unsupported');
    return first;
  };
  return {
    mode, themeIDs: ids, cssVars: { light: L.tokens, dark: D.tokens }, fontSize, padding: nativePadding(s.padding), terminalFontSize,
    agentAvatarTokens: { light: L.agentTokens, dark: D.agentTokens }, toolTokens: { light: L.toolTokens, dark: D.toolTokens }, contextUsageTokens: { light: L.contextUsageTokens, dark: D.contextUsageTokens },
    timeFormatPreference: s.timeFormatPreference === 'auto' || s.timeFormatPreference === '12h' || s.timeFormatPreference === '24h' ? s.timeFormatPreference : null,
    collapsibleUserMessages: enabledPreference(s.collapsibleUserMessages), chatRenderMode: s.chatRenderMode === 'live' ? 'live' : 'sorted',
    activityRenderMode: s.activityRenderMode === 'summary' ? 'summary' : 'collapsed',
    sessionGoalEnabled: enabledPreference(s.sessionGoalEnabled), showAssistantTps: enabledPreference(s.showAssistantTps),
    showTurnChangedFiles: enabledPreference(s.showTurnChangedFiles), collapsibleThinkingBlocks: enabledPreference(s.collapsibleThinkingBlocks), followUpBehavior,
    ...(typeof s.wideChatLayoutEnabled === 'boolean' ? { wideChatLayoutEnabled: s.wideChatLayoutEnabled } : {}),
    ...(typeof s.chatAmbientBackdropEnabled === 'boolean' ? { chatAmbientBackdropEnabled: s.chatAmbientBackdropEnabled } : {}),
    diffLayoutPreference: s.diffLayoutPreference === undefined ? 'inline' : nativeDiffLayoutPreference(s.diffLayoutPreference),
    messageStreamTransport: s.messageStreamTransport === undefined ? 'auto' : s.messageStreamTransport === 'auto' || s.messageStreamTransport === 'ws' || s.messageStreamTransport === 'sse' ? s.messageStreamTransport : null,
    weekStartPreference: editorWeekPreference(s),
    fonts: { ui, mono: monoOpt.source?.family || 'monospace', assistantLight: rendererFamily(L.theme), assistantDark: rendererFamily(D.theme) },
    webTheme: { light: L.theme, dark: D.theme, uiStack: uiOpt.stack, monoStack: monoOpt.stack },
  };
}

/** Reuse the actual Web generator supplied by the GUI-only caller; do not pull
 * browser runtime modules into the native appearance sync's dependency graph. */
export function nativeFullThemeCSS(appearance: NativeAppearance | null, variant: 'light' | 'dark', generate: (theme: Theme) => string): string {
  if (!appearance?.webTheme) throw new Error('GUI_APPEARANCE_UNAVAILABLE');
  const mode = appearance.mode === 'system' ? variant : appearance.mode, { uiStack, monoStack } = appearance.webTheme;
  const typography = (Object.keys(MOBILE_SEMANTIC_TYPOGRAPHY) as SemanticTypographyKey[]).map(key => {
    // Device code scale is projected by the single native appearance root.
    const pt = parseFloat(MOBILE_SEMANTIC_TYPOGRAPHY[key]) * 16 * (key === 'code' ? (appearance.codeFontSize ?? 100) / 100 : appearance.fontSize / 100);
    return `${getTypographyVariable(key)}: calc(${Math.round(pt * 1000) / 1000} * var(--dpt, 1px));`;
  }).join('\n');
  return `:root {\n${generate(appearance.webTheme[mode])}\n--font-sans: ${uiStack};\n--font-heading: ${uiStack};\n--font-family-sans: ${uiStack};\n--font-mono: ${monoStack};\n--font-family-mono: ${monoStack};\n--ui-regular-font-weight: 400;\n${typography}\n}\nbody { font-family: var(--font-sans); }`;
}

export function nativeTypographyStyle(appearance: AppliedNativeAppearance | null, role: SemanticTypographyKey, options?: { desktop?: boolean }) {
  const scale = (role === 'code' ? appearance?.codeFontSize ?? 100 : appearance?.fontSize ?? 100) / 100;
  const table = options?.desktop ? SEMANTIC_TYPOGRAPHY : MOBILE_SEMANTIC_TYPOGRAPHY;
  const style = { fontFamily: role === 'code' ? appearance?.monoFontFamily ?? 'monospace' : appearance?.uiFontFamily ?? 'system-ui', fontSize: parseFloat(table[role]) * 16 * scale };
  // Same leading-relaxed body contract as shared CSSVariableGenerator, in native points.
  return role === 'markdown' ? { ...style, lineHeight: style.fontSize * 1.625 } : style;
}

export function createNativeAppearanceSync(deps: {
  readSettings: () => Promise<unknown>; readThemes: () => Promise<unknown>; reset: (scope: AppearanceScope | null) => Promise<number>;
  apply: (scope: AppearanceScope, revision: number, appearance: NativeAppearance) => Promise<Pick<AppliedNativeAppearance, 'uiFontFamily' | 'monoFontFamily' | 'assistantFontFamilies' | 'unsupportedFonts' | 'systemColorScheme'> & NativeFontState>;
  changed: (value: AppliedNativeAppearance | null) => void; reasoningChanged?: (enabled: boolean) => void; failed: (message: string) => void;
}) {
  let generation = 0, scope: AppearanceScope | null = null, revision: Promise<number> = Promise.resolve(0);
  let resetFailed = false, paused = false, flight: Promise<void> | undefined, signature = '', value: AppliedNativeAppearance | null = null;
  let readers = { readSettings: deps.readSettings, readThemes: deps.readThemes };
  const trackReset = (cap: number, fallback: string) => { void revision.catch(e => { if (cap === generation) { resetFailed = true; deps.failed(e instanceof Error ? e.message : fallback); } }); };
  function setScope(next: AppearanceScope | null) {
    generation++; scope = next; flight = undefined; signature = ''; resetFailed = paused = false;
    deps.reasoningChanged?.(false); value = null; deps.changed(null); deps.failed('');
    revision = deps.reset(next);
    // Observe a reset failure even if this scope is disconnected and no GET follows.
    trackReset(generation, 'Native appearance reset failed');
  }
  const pause = () => { generation++; flight = undefined; paused = true; };
  /** Renew the native revision and confirm the retained appearance before the next GET. */
  function rebind(hold = false, next?: { scope: AppearanceScope; readSettings: () => Promise<unknown>; readThemes: () => Promise<unknown> }) {
    if (!scope) return;
    if (next) {
      if (next.scope.hostID !== scope.hostID || next.scope.url !== scope.url) throw new Error('Native appearance reader Host changed');
      scope = next.scope; readers = { readSettings: next.readSettings, readThemes: next.readThemes };
    }
    generation++; flight = undefined; resetFailed = false; paused = hold;
    const cap = generation, selected = scope, prev = value;
    revision = (async () => {
      const nextRev = await deps.reset(selected);
      if (cap === generation && prev) {
        const resolved = await deps.apply(selected, nextRev, prev);
        if (cap === generation) { value = { ...prev, ...resolved, sourceHost: { ...selected } }; deps.changed(value); }
      }
      return nextRev;
    })();
    trackReset(generation, 'Native appearance restore failed');
  }
  function refresh(): Promise<void> {
    if (!scope || paused) return Promise.resolve();
    if (flight) return flight;
    if (resetFailed) { resetFailed = false; signature = ''; const cap = generation; revision = deps.reset(scope); void revision.catch(() => { if (cap === generation) resetFailed = true; }); }
    const cap = generation, selected = scope, reset = revision, selectedReaders = readers, current = () => cap === generation;
    return (flight = Promise.resolve().then(async () => {
      try {
        if (!current()) return;
        const settings = settingsObject(await selectedReaders.readSettings());
        if (!current()) return;
        deps.reasoningChanged?.(settings.showReasoningTraces === true);
        const nativeRev = await reset; if (!current()) return;
        const appearance = await appearanceFromSettings(settings, selectedReaders.readThemes); if (!current()) return;
        const next = appearanceSignature(appearance);
        if (next !== signature) {
          const resolved = await deps.apply(selected, nativeRev, appearance); if (!current()) return;
          signature = next; value = { ...appearance, ...resolved, sourceHost: { ...selected } }; deps.changed(value);
        }
        deps.failed('');
      } catch (e) { if (current()) deps.failed(e instanceof Error ? e.message : 'Native appearance sync failed'); }
      finally { if (current()) flight = undefined; }
    }));
  }
  /** Confirmation must not adopt a read which started before its caller's ACK. */
  async function refreshAfterCurrent(isCurrent: () => boolean): Promise<void> {
    const cap = generation, selected = scope;
    const assertCurrent = () => { if (!selected || scope !== selected || generation !== cap || paused || !isCurrent()) throw new Error('Native appearance confirmation retired'); };
    assertCurrent(); if (flight) await flight; assertCurrent(); await refresh(); assertCurrent();
  }
  return { setScope, pause, rebind, refresh, refreshAfterCurrent, hold: async () => { rebind(true); await revision; }, resume: () => { paused = false; } };
}
