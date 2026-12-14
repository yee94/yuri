import { signal, Storage, untracked } from 'nsh';
import { BUILT_IN_CHROME_DECORATIONS } from '../ui/src/lib/gui-plugins/builtin-christmas-skin';
import { isValidTheme } from '../ui/src/contexts/theme-validation';
import type {
  GuiChromeDecoration,
  GuiChromeRimStyle,
  GuiChromeSlotId,
  GuiChromeSlotSpec,
} from '../ui/src/lib/gui-plugins/chrome-decorations';
import type { Theme } from '../ui/src/types/theme';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';

type HostChromeCatalog = Readonly<{
  scope?: RuntimeScope;
  themes: readonly Theme[];
  decorations: readonly GuiChromeDecoration[];
}>;

const EMPTY_THEMES: readonly Theme[] = Object.freeze([]);
const EMPTY_DECORATIONS: readonly GuiChromeDecoration[] = Object.freeze([]);
const DEFAULT_HOST_KEY = '__default__';
const THEME_CACHE_PREFIX = 'gui-plugin-themes-v1.';

const catalogs = signal<ReadonlyMap<string, HostChromeCatalog>>(new Map());
const primedHosts = new Set<string>();
const themeListeners = new Set<(hostID: string) => void>();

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

function matchesTheme(decoration: GuiChromeDecoration, themeId: string | undefined): boolean {
  if (!decoration.whenThemeIds || decoration.whenThemeIds.length === 0) return true;
  if (!themeId) return false;
  if (decoration.whenThemeIds.includes(themeId)) return true;
  const local = localThemeId(themeId);
  return local !== undefined && decoration.whenThemeIds.includes(local);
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
    next.set(key, Object.freeze({ themes: valid, decorations: currentMap.get(key)?.decorations ?? EMPTY_DECORATIONS }));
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
): void {
  if (!sameRuntimeScope(scope, current())) return;
  const key = hostKey(scope.hostID);
  const nextThemes = themes?.length ? Object.freeze([...themes]) : EMPTY_THEMES;
  const nextDecorations = decorations?.length ? Object.freeze([...decorations]) : EMPTY_DECORATIONS;
  const prevMap = untracked(catalogs);
  const prev = prevMap.get(key);
  const themesChanged = JSON.stringify(prev?.themes ?? EMPTY_THEMES) !== JSON.stringify(nextThemes);
  const nextMap = new Map(prevMap);
  if (nextThemes.length || nextDecorations.length) {
    nextMap.set(key, Object.freeze({ scope, themes: nextThemes, decorations: nextDecorations }));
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
): readonly GuiChromeDecoration[] {
  const map = catalogs();
  let entry = map.get(hostKey(hostID));
  if (!entry && !hostID && map.size === 1) {
    entry = map.values().next().value;
  }
  const combined = entry?.decorations.length
    ? [...BUILT_IN_CHROME_DECORATIONS, ...entry.decorations]
    : BUILT_IN_CHROME_DECORATIONS;
  if (combined.length === 0) return EMPTY_DECORATIONS;
  const matched = combined.filter(item => matchesTheme(item, themeId));
  return matched.length ? matched : EMPTY_DECORATIONS;
}

export function activeChromeSlot(
  hostID: string | undefined | null,
  themeId: string | undefined,
  slotId: GuiChromeSlotId,
): GuiChromeSlotSpec | undefined {
  const list = activeChromeDecorations(hostID, themeId);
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
): GuiChromeRimStyle | undefined {
  const list = activeChromeDecorations(hostID, themeId);
  let winner: GuiChromeRimStyle | undefined;
  for (const item of list) {
    const rim = item.chrome?.[kind];
    if (rim) winner = rim;
  }
  return winner;
}
