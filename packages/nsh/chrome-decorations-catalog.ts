import { signal, Storage, untracked } from 'nsh';
import { BUILT_IN_CHROME_DECORATIONS } from '../ui/src/lib/gui-plugins/builtin-christmas-skin';
import { isValidTheme } from '../ui/src/contexts/theme-validation';
import {
  readGuiThemeChrome,
  type GuiChromeBrandReplacement,
  type GuiChromeDecoration,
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

const catalogs = signal<ReadonlyMap<string, HostChromeCatalog>>(new Map());
const primedHosts = new Set<string>();
const themeListeners = new Set<(hostID: string) => void>();
const parsedThemeChromeCache = new WeakMap<Theme, GuiChromeDecoration | null>();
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

function catalogEntryForHost(hostID: string | undefined | null): HostChromeCatalog | undefined {
  const map = catalogs();
  let entry = map.get(hostKey(hostID));
  if (!entry && !hostID && map.size === 1) {
    entry = map.values().next().value;
  }
  return entry;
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
  const themesChanged = JSON.stringify(prev?.themes ?? EMPTY_THEMES) !== JSON.stringify(nextThemes);
  const nextMap = new Map(prevMap);
  if (nextThemes.length || nextDecorations.length || nextBranding.length) {
    nextMap.set(key, Object.freeze({ scope, themes: nextThemes, decorations: nextDecorations, branding: nextBranding }));
  } else {
    nextMap.delete(key);
  }
  catalogs.set(nextMap);
  primedHosts.add(key);
  if (nextThemes.length) {
    void Storage.setItem(THEME_CACHE_PREFIX + key, JSON.stringify(nextThemes)).catch(() => {});
  } else {
    void Storage.removeItem(THEME_CACHE_PREFIX + key).catch(() => {});
  }
  if (themesChanged) {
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

export function activeChromeDecorations(
  hostID: string | undefined | null,
  themeId: string | undefined,
  activeTheme?: Theme,
): readonly GuiChromeDecoration[] {
  const entry = catalogEntryForHost(hostID);
  const themeInline = inlineThemeDecoration(activeTheme);
  const combined: GuiChromeDecoration[] = [];
  for (const item of BUILT_IN_CHROME_DECORATIONS) {
    if (matchesThemeIds(item.whenThemeIds, themeId)) combined.push(item);
  }
  if (themeInline && matchesThemeIds(themeInline.whenThemeIds, themeId)) {
    combined.push(themeInline);
  }
  if (entry?.decorations.length) {
    for (const item of entry.decorations) {
      if (matchesThemeIds(item.whenThemeIds, themeId)) combined.push(item);
    }
  }
  return combined.length ? combined : EMPTY_DECORATIONS;
}

export function activeChromeSlot(
  hostID: string | undefined | null,
  themeId: string | undefined,
  slotId: GuiChromeSlotId,
  activeTheme?: Theme,
): GuiChromeSlotSpec | undefined {
  const list = activeChromeDecorations(hostID, themeId, activeTheme);
  let winner: GuiChromeSlotSpec | undefined;
  for (const item of list) {
    const slot = item.slots[slotId];
    if (slot) winner = slot;
  }
  return winner;
}

export function activeChromeRim(
  hostID: string | undefined | null,
  themeId: string | undefined,
  kind: 'composerRim' | 'sidebarRim',
  activeTheme?: Theme,
): GuiChromeRimStyle | undefined {
  const list = activeChromeDecorations(hostID, themeId, activeTheme);
  let winner: GuiChromeRimStyle | undefined;
  for (const item of list) {
    const rim = item.chrome?.[kind];
    if (rim) winner = rim;
  }
  return winner;
}

export function activeBrandReplacement(
  hostID: string | undefined | null,
  themeId: string | undefined,
  activeTheme?: Theme,
): GuiChromeBrandReplacement | undefined {
  let mark: GuiChromeBrandReplacement['mark'];
  let wordmark: GuiChromeBrandReplacement['wordmark'];
  const list = activeChromeDecorations(hostID, themeId, activeTheme);
  for (const item of list) {
    if (item.brand?.mark) mark = item.brand.mark;
    if (item.brand?.wordmark) wordmark = item.brand.wordmark;
  }
  const entry = catalogEntryForHost(hostID);
  if (entry?.branding.length) {
    // `GuiPluginAppearance` publishes branding highest-priority-first; walk in reverse so highest wins.
    for (let i = entry.branding.length - 1; i >= 0; i--) {
      const item = entry.branding[i];
      if (!matchesThemeIds(item.whenThemeIds, themeId)) continue;
      if (item.logo) mark = item.logo;
      if (item.wordmark) wordmark = item.wordmark;
    }
  }
  if (!mark && !wordmark) return undefined;
  return { ...(mark ? { mark } : {}), ...(wordmark ? { wordmark } : {}) };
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
