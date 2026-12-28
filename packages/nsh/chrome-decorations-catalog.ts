import { platform, signal, Storage, untracked } from 'nsh';
import { getBuiltInChromeDecorations } from '../ui/src/lib/gui-plugins/builtin-christmas-skin';
import { isValidTheme } from '../ui/src/contexts/theme-validation';
import {
  readGuiThemeChrome,
  type GuiChromeBrandReplacement,
  type GuiChromeDecoration,
  type GuiChromeHeaderScrimMode,
  type GuiChromeRimStyle,
  type GuiChromeSlotId,
  type GuiChromeSlotSpec,
  type GuiWireBranding,
} from '../ui/src/lib/gui-plugins/chrome-decorations';
import type { Theme } from '../ui/src/types/theme';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';

type HostChromeCatalog = Readonly<{
  scope?: RuntimeScope;
  themes: readonly Theme[];
  decorations: readonly GuiChromeDecoration[];
  branding: readonly GuiWireBranding[];
}>;

export type BrandThemeScope = Readonly<{
  hostID?: string;
  themeId?: string;
  activeTheme?: Theme;
}>;

const EMPTY_THEMES: readonly Theme[] = Object.freeze([]);
const EMPTY_DECORATIONS: readonly GuiChromeDecoration[] = Object.freeze([]);
const EMPTY_BRANDING: readonly GuiWireBranding[] = Object.freeze([]);
const DEFAULT_HOST_KEY = '__default__';
const THEME_CACHE_PREFIX = 'gui-plugin-themes-v1.';

type ResolvedThemeChrome = Readonly<{
  decorations: readonly GuiChromeDecoration[];
  slots: Partial<Record<GuiChromeSlotId, GuiChromeSlotSpec>>;
  composerRim?: GuiChromeRimStyle;
  sidebarRim?: GuiChromeRimStyle;
  headerScrim?: GuiChromeHeaderScrimMode;
  brand?: GuiChromeBrandReplacement;
}>;

const EMPTY_RESOLVED: ResolvedThemeChrome = Object.freeze({
  decorations: EMPTY_DECORATIONS,
  slots: Object.freeze({}),
});
const MAX_RESOLVED_CACHE_ENTRIES = 32;

const catalogs = signal<ReadonlyMap<string, HostChromeCatalog>>(new Map());
const primedHosts = new Set<string>();
const themeListeners = new Set<(hostID: string) => void>();
const parsedThemeChromeCache = new WeakMap<Theme, GuiChromeDecoration | null>();
const resolvedCacheByCatalog = new WeakMap<
  ReadonlyMap<string, HostChromeCatalog>,
  {
    byKey: Map<string, ResolvedThemeChrome>;
    byInlineTheme: WeakMap<Theme, Map<string, ResolvedThemeChrome>>;
  }
>();
let brandThemeScopeReader: ((dark: boolean) => BrandThemeScope | undefined) | null = null;

export function registerBrandThemeScopeReader(
  reader: ((dark: boolean) => BrandThemeScope | undefined) | null,
): void {
  brandThemeScopeReader = reader;
}

function hostKey(hostID: string | undefined | null): string {
  return hostID && hostID.trim() ? hostID.trim() : DEFAULT_HOST_KEY;
}

function localThemeId(themeId: string): string | undefined {
  if (!themeId.startsWith('gui:')) return undefined;
  try {
    const parsed = JSON.parse(themeId.slice(4));
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[1] === 'string') {
      return parsed[1];
    }
  } catch { /* Ignore non-JSON gui ids. */ }
  return undefined;
}

function matchesThemeIds(whenThemeIds: readonly string[] | undefined, themeId: string | undefined): boolean {
  if (!whenThemeIds || whenThemeIds.length === 0) return true;
  if (!themeId) return false;
  if (whenThemeIds.includes(themeId)) return true;
  const local = localThemeId(themeId);
  return local !== undefined && whenThemeIds.includes(local);
}

function inlineThemeDecoration(activeTheme: Theme | undefined): GuiChromeDecoration | null {
  if (!activeTheme || activeTheme.chrome === undefined) return null;
  if (parsedThemeChromeCache.has(activeTheme)) {
    return parsedThemeChromeCache.get(activeTheme) ?? null;
  }
  const parsed = readGuiThemeChrome(activeTheme.metadata.id, activeTheme.chrome);
  parsedThemeChromeCache.set(activeTheme, parsed);
  return parsed;
}

export function subscribeGuiPluginThemes(listener: (hostID: string) => void): () => void {
  themeListeners.add(listener);
  return () => { themeListeners.delete(listener); };
}

export async function primeGuiPluginThemes(hostID: string | undefined | null): Promise<readonly Theme[]> {
  const key = hostKey(hostID);
  const existing = untracked(catalogs).get(key);
  if (existing?.scope) return existing.themes;
  if (primedHosts.has(key)) return existing?.themes ?? EMPTY_THEMES;
  primedHosts.add(key);
  try {
    const raw = await Storage.getItem(THEME_CACHE_PREFIX + key);
    if (!raw) return EMPTY_THEMES;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_THEMES;
    const valid = Object.freeze(parsed.filter(isValidTheme));
    if (!valid.length) return EMPTY_THEMES;
    const currentMap = untracked(catalogs);
    if (currentMap.get(key)?.scope) return currentMap.get(key)!.themes;
    const next = new Map(currentMap);
    const prev = currentMap.get(key);
    next.set(
      key,
      Object.freeze({
        themes: valid,
        decorations: prev?.decorations ?? EMPTY_DECORATIONS,
        branding: prev?.branding ?? EMPTY_BRANDING,
      }),
    );
    catalogs.set(next);
    return valid;
  } catch {
    return EMPTY_THEMES;
  }
}

function samePayloadJson(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a === b) return true;
  if (a.length === 0 && b.length === 0) return true;
  if (a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function setChromeDecorationsCatalog(
  scope: RuntimeScope,
  current: () => RuntimeScope | null,
  decorations?: readonly GuiChromeDecoration[],
  themes?: readonly Theme[],
  branding?: readonly GuiWireBranding[],
): void {
  if (!sameRuntimeScope(scope, current())) return;
  const key = hostKey(scope.hostID);
  const nextThemes = themes?.length ? Object.freeze([...themes]) : EMPTY_THEMES;
  const nextDecorations = decorations?.length ? Object.freeze([...decorations]) : EMPTY_DECORATIONS;
  const nextBranding = branding?.length ? Object.freeze([...branding]) : EMPTY_BRANDING;
  const prevMap = untracked(catalogs);
  const prev = prevMap.get(key);
  const nextEmpty = nextThemes.length === 0 && nextDecorations.length === 0 && nextBranding.length === 0;
  if (!prev && nextEmpty) {
    primedHosts.add(key);
    return;
  }
  const prevThemes = prev?.themes ?? EMPTY_THEMES;
  const prevThemesJson = prevThemes.length ? JSON.stringify(prevThemes) : '';
  const nextThemesJson = nextThemes.length ? JSON.stringify(nextThemes) : '';
  const themesChanged = prevThemesJson !== nextThemesJson;
  const unchanged =
    !!prev &&
    !nextEmpty &&
    !themesChanged &&
    sameRuntimeScope(prev.scope ?? null, scope) &&
    samePayloadJson(prev.decorations, nextDecorations) &&
    samePayloadJson(prev.branding, nextBranding);
  primedHosts.add(key);
  if (unchanged) return;
  const nextMap = new Map(prevMap);
  if (!nextEmpty) {
    nextMap.set(key, Object.freeze({ scope, themes: nextThemes, decorations: nextDecorations, branding: nextBranding }));
  } else {
    nextMap.delete(key);
  }
  catalogs.set(nextMap);
  if (themesChanged) {
    if (nextThemes.length) {
      void Storage.setItem(THEME_CACHE_PREFIX + key, nextThemesJson).catch(() => {});
    } else {
      void Storage.removeItem(THEME_CACHE_PREFIX + key).catch(() => {});
    }
    for (const listener of themeListeners) listener(scope.hostID);
  }
}

export function guiPluginThemesForHost(hostID: string | undefined | null): readonly Theme[] {
  const entry = catalogs().get(hostKey(hostID));
  if (entry) return entry.themes;
  if (!hostID) {
    for (const value of catalogs().values()) {
      if (value.themes.length) return value.themes;
    }
  }
  return EMPTY_THEMES;
}

function resolveThemeChrome(
  hostID: string | undefined | null,
  themeId: string | undefined,
  activeTheme?: Theme,
): ResolvedThemeChrome {
  const map = catalogs();
  const hKey = hostKey(hostID);
  const cacheKey = `${hKey}\0${themeId ?? ''}`;
  let bucket = resolvedCacheByCatalog.get(map);
  if (!bucket) {
    bucket = { byKey: new Map(), byInlineTheme: new WeakMap() };
    resolvedCacheByCatalog.set(map, bucket);
  }
  const hasInlineChrome = !!activeTheme && activeTheme.chrome !== undefined;
  let store: Map<string, ResolvedThemeChrome>;
  if (hasInlineChrome) {
    let themeMap = bucket.byInlineTheme.get(activeTheme);
    if (!themeMap) {
      themeMap = new Map();
      bucket.byInlineTheme.set(activeTheme, themeMap);
    }
    store = themeMap;
  } else {
    store = bucket.byKey;
  }
  const cached = store.get(cacheKey);
  if (cached) return cached;

  let entry = map.get(hKey);
  if (!entry && !hostID && map.size === 1) {
    entry = map.values().next().value;
  }
  const builtIn = getBuiltInChromeDecorations(themeId);
  const themeInline = hasInlineChrome ? inlineThemeDecoration(activeTheme) : null;
  const combined: GuiChromeDecoration[] = [];
  for (const item of builtIn) {
    if (matchesThemeIds(item.whenThemeIds, themeId)) combined.push(item);
  }
  if (themeInline && matchesThemeIds(themeInline.whenThemeIds, themeId)) {
    combined.push(themeInline);
  }
  if (entry?.decorations.length) {
    for (const item of entry.decorations) {
      // The desktop ambient preference now owns this effect, including on Hosts that still list the npm plugin.
      if (platform?.desktop && item.pluginId === 'yuri-fluid-glow' && item.id === 'glow') continue;
      if (matchesThemeIds(item.whenThemeIds, themeId)) combined.push(item);
    }
  }

  let resolved: ResolvedThemeChrome;
  if (combined.length === 0 && (!entry?.branding.length)) {
    resolved = EMPTY_RESOLVED;
  } else {
    const slots: Partial<Record<GuiChromeSlotId, GuiChromeSlotSpec>> = {};
    let composerRim: GuiChromeRimStyle | undefined;
    let sidebarRim: GuiChromeRimStyle | undefined;
    let headerScrim: GuiChromeHeaderScrimMode | undefined;
    let mark: GuiChromeBrandReplacement['mark'];
    let wordmark: GuiChromeBrandReplacement['wordmark'];
    for (const item of combined) {
      for (const slotId of Object.keys(item.slots) as GuiChromeSlotId[]) {
        const slot = item.slots[slotId];
        if (slot) slots[slotId] = slot;
      }
      if (item.chrome?.composerRim) composerRim = item.chrome.composerRim;
      if (item.chrome?.sidebarRim) sidebarRim = item.chrome.sidebarRim;
      if (item.chrome?.headerScrim) headerScrim = item.chrome.headerScrim;
      if (item.brand?.mark) mark = item.brand.mark;
      if (item.brand?.wordmark) wordmark = item.brand.wordmark;
    }
    if (entry?.branding.length) {
      // `GuiPluginAppearance` publishes branding highest-priority-first; walk in reverse so highest wins.
      for (let i = entry.branding.length - 1; i >= 0; i--) {
        const item = entry.branding[i];
        if (!matchesThemeIds(item.whenThemeIds, themeId)) continue;
        if (item.logo) mark = item.logo;
        if (item.wordmark) wordmark = item.wordmark;
      }
    }
    const brand =
      mark || wordmark
        ? Object.freeze({ ...(mark ? { mark } : {}), ...(wordmark ? { wordmark } : {}) })
        : undefined;
    resolved = Object.freeze({
      decorations: combined.length ? Object.freeze(combined) : EMPTY_DECORATIONS,
      slots: Object.freeze(slots),
      ...(composerRim ? { composerRim } : {}),
      ...(sidebarRim ? { sidebarRim } : {}),
      ...(headerScrim ? { headerScrim } : {}),
      ...(brand ? { brand } : {}),
    });
  }

  if (store.size >= MAX_RESOLVED_CACHE_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(cacheKey, resolved);
  return resolved;
}

export function activeChromeDecorations(
  hostID: string | undefined | null,
  themeId: string | undefined,
  activeTheme?: Theme,
): readonly GuiChromeDecoration[] {
  return resolveThemeChrome(hostID, themeId, activeTheme).decorations;
}

export function activeChromeSlot(
  hostID: string | undefined | null,
  themeId: string | undefined,
  slotId: GuiChromeSlotId,
  activeTheme?: Theme,
): GuiChromeSlotSpec | undefined {
  return resolveThemeChrome(hostID, themeId, activeTheme).slots[slotId];
}

export function activeChromeRim(
  hostID: string | undefined | null,
  themeId: string | undefined,
  kind: 'composerRim' | 'sidebarRim',
  activeTheme?: Theme,
): GuiChromeRimStyle | undefined {
  return resolveThemeChrome(hostID, themeId, activeTheme)[kind];
}

export function activeChromeHeaderScrim(
  hostID: string | undefined | null,
  themeId: string | undefined,
  activeTheme?: Theme,
): GuiChromeHeaderScrimMode | undefined {
  return resolveThemeChrome(hostID, themeId, activeTheme).headerScrim;
}

export function activeBrandReplacement(
  hostID: string | undefined | null,
  themeId: string | undefined,
  activeTheme?: Theme,
): GuiChromeBrandReplacement | undefined {
  return resolveThemeChrome(hostID, themeId, activeTheme).brand;
}

export function resolveActiveBrandAsset(
  kind: 'mark' | 'wordmark',
  dark: boolean,
): string | undefined {
  const scope = brandThemeScopeReader?.(dark);
  if (!scope) return undefined;
  const brand = activeBrandReplacement(scope.hostID, scope.themeId, scope.activeTheme);
  const variant = kind === 'mark' ? brand?.mark : brand?.wordmark;
  if (!variant) return undefined;
  return dark ? variant.dark : variant.light;
}
