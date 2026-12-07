import { cleanup, colorScheme, computed, effect, host, lifecycle, platform, setColorScheme, signal, token, untracked, type TextStyle, type ViewStyle } from 'nsh';
import type { SemanticTypographyKey } from '../ui/src/lib/typography';
import { app, captureHostRequest, epoch } from './state';
import { bindRequest, native } from './runtime';
import { runtimeEventFrom } from './model';
import { createNativeAppearanceSync, appearanceFromSettings, nativeAppearanceModePatch, nativeTypographyStyle, nativeFullThemeCSS, type AppliedNativeAppearance, type NativeAppearanceMode, type NativeTimeFormatPreference } from './appearance-core';
import type { Theme } from '../ui/src/types/theme';
import { settingsObject } from './settings-protocol';
import { t } from './i18n';
import { deviceAppearance, loadDeviceAppearance } from './device-appearance';
import type { TextViewStyles } from 'nsh/base';
import { nativeLayoutDensity } from './native-density';
import { sameRuntimeScope } from './runtime-scope';
import { adoptNativeFontEvent, nativeFontEvent, type NativeFontEvent } from './native-font-projection';

export const nativeAppearance = { current: signal<AppliedNativeAppearance | null>(null), showReasoningTraces: signal(false), error: signal(''), saving: signal(false) };
const isAppearanceForeground = () => (platform?.desktop === true ? lifecycle() !== 'background' : lifecycle() === 'active');
let refreshAppearance: ((afterCurrent?: () => boolean) => Promise<void>) | undefined, activeSync: ReturnType<typeof createNativeAppearanceSync> | undefined;
let writeRevision = 0, mounted = false, reconcileFontProjection: (() => void) | undefined;

export const refreshNativeAppearance = (afterCurrent?: () => boolean) => refreshAppearance?.(afterCurrent) ?? Promise.resolve();
export async function retryNativeAppearanceFonts(): Promise<void> {
  const v = nativeAppearance.current(), conn = app.connection(), gen = epoch(), receipt = app.runtimeScope();
  if (!v || !conn || !receipt || v.sourceHost?.hostID !== conn.id || v.sourceHost?.generation !== gen || lifecycle() !== 'active' || v.fontRevision === undefined || v.fontTicket === undefined) return;
  try {
    const res = nativeFontEvent(await native('appearance.fonts.retry', { hostID: conn.id, fontRevision: v.fontRevision, fontTicket: v.fontTicket }));
    if (!res || gen !== epoch() || !sameRuntimeScope(receipt, app.runtimeScope()) || lifecycle() !== 'active' || nativeAppearance.current()?.fontTicket !== v.fontTicket) return;
    // Retry creates a new ticket; adopt it only while the old selection is current.
    const cur = nativeAppearance.current();
    if (cur) { nativeAppearance.current.set(adoptNativeFontEvent({ ...cur, fontTicket: res.fontTicket }, res, app.connection()?.id, gen)); reconcileFontProjection?.(); }
  } catch { if (gen === epoch() && sameRuntimeScope(receipt, app.runtimeScope())) nativeAppearance.error.set('Native font retry failed'); }
}

/** Missing/unrecognized Host field is unknown; the formatter may explicitly choose locale-auto with `?? 'auto'`. */
export const nativeTimeFormat = (): NativeTimeFormatPreference | null => nativeAppearance.current()?.timeFormatPreference ?? null;
/** Read-only JS palette from the same Host snapshot; deliberately not part of the Swift override schema. */
export const nativeAgentPaletteTokens = (): Readonly<Record<string, string>> => nativeAppearance.current()?.agentAvatarTokens[colorScheme()] ?? {};
export const nativeToolPaletteTokens = () => nativeAppearance.current()?.toolTokens[colorScheme()];
/** Web's indent rail beside expanded Activity/tool rows (`--tools-border` at 40%); falls back to the plain border before a Host snapshot. */
export const nativeToolRailStyle = () => ({ borderLeftColor: nativeToolPaletteTokens()?.rail ?? String(token('border')) });
/** Same root snapshot and Host fence as typography; no independent settings read. */
export const nativeDensity = computed(() => nativeLayoutDensity(nativeAppearance.current()?.padding, platform.os));
/** Pure read of the already applied canonical appearance; no preview GET or Host write. */
export const nativeGuiThemeCSS = (generate: (theme: Theme) => string): string => nativeFullThemeCSS(nativeAppearance.current(), colorScheme(), generate);

/** User-triggered canonical Host mutation; legacy local Storage `appearance` is deliberately not an input. */
export async function saveNativeAppearanceMode(mode: NativeAppearanceMode, isCurrent: () => boolean, request?: ReturnType<typeof captureHostRequest>): Promise<void> {
  if (!['light', 'dark', 'system'].includes(mode) || nativeAppearance.saving() || !request) throw new Error(t('chat.chatInput.toast.reloadFailed'));
  const conn = app.connection()?.id, cap = epoch(), sync = activeSync, op = ++writeRevision;
  const current = () => op === writeRevision && isCurrent() && cap === epoch() && conn === app.connection()?.id && lifecycle() === 'active';
  if (!current()) throw new Error(t('chat.chatInput.toast.reloadFailed'));
  nativeAppearance.saving.set(true); let failed = false;
  try {
    await sync?.hold(); if (!current()) return;
    const settings = settingsObject(await request('/api/config/settings')), themes = () => request('/api/config/themes');
    if (!current()) return;
    const before = await appearanceFromSettings(settings, themes); if (!current()) return;
    const patch = nativeAppearanceModePatch(before, mode, nativeAppearance.current()?.systemColorScheme ?? colorScheme());
    // Validate the newly selected palette before changing the canonical Host preference.
    await appearanceFromSettings({ ...settings, ...patch }, themes); if (!current()) return;
    settingsObject(await request('/api/config/settings', 'PUT', patch));
  } catch { failed = current(); }
  finally {
    if (current()) { sync?.resume(); await sync?.refresh(); if (failed) nativeAppearance.error.set('Native appearance update failed'); }
    if (op === writeRevision) nativeAppearance.saving.set(false);
  }
  if (failed || (current() && !!nativeAppearance.error())) throw new Error(t('chat.chatInput.toast.reloadFailed'));
}

/** Mount exactly once at the application root; never under chat or token consumers. */
export function NativeAppearanceSync() {
  if (mounted) throw new Error('NativeAppearanceSync already mounted');
  mounted = true;
  let pendingFonts: { event: NativeFontEvent; generation: number } | undefined;
  reconcileFontProjection = () => { if (pendingFonts?.generation === epoch() && lifecycle() === 'active') nativeAppearance.current.set(adoptNativeFontEvent(nativeAppearance.current(), pendingFonts.event, app.connection()?.id, epoch())); };
  const readers = (request: ReturnType<typeof captureHostRequest>) => ({ readSettings: () => request('/api/config/settings'), readThemes: () => request('/api/config/themes') });
  const createSync = (request: ReturnType<typeof captureHostRequest>) => createNativeAppearanceSync({
    ...readers(request),
    reset: async scope => (await native<{ revision: number }>('appearance.reset', { hostID: scope?.hostID ?? null })).revision,
    apply: (scope, revision, a) => native('appearance.apply', { hostID: scope.hostID, revision, mode: a.mode, cssVars: a.cssVars, fonts: a.fonts }),
    changed: value => {
      let next: AppliedNativeAppearance | null = value ? { ...value, codeFontSize: deviceAppearance()?.codeFontSize ?? null } : null;
      if (next && pendingFonts?.generation === epoch()) next = adoptNativeFontEvent(next, pendingFonts.event, app.connection()?.id, epoch());
      if (!value) pendingFonts = undefined;
      const prevMode = nativeAppearance.current()?.mode ?? 'system', mode = value?.mode ?? 'system';
      nativeAppearance.current.set(next);
      if (mode !== prevMode) setColorScheme(mode);
    },
    reasoningChanged: enabled => nativeAppearance.showReasoningTraces.set(enabled),
    failed: msg => nativeAppearance.error.set(msg),
  });
  refreshAppearance = afterCurrent => !afterCurrent ? activeSync?.refresh() ?? Promise.resolve()
    : activeSync ? activeSync.refreshAfterCurrent(afterCurrent).catch(() => { throw new Error(t('chat.chatInput.toast.reloadFailed')); })
    : Promise.reject(new Error(t('chat.chatInput.toast.reloadFailed')));

  // One root subscription projects device typography into the existing appearance signal.
  void loadDeviceAppearance().catch(() => {});
  effect(() => { const codeFontSize = deviceAppearance()?.codeFontSize ?? null; untracked(() => { const v = nativeAppearance.current(); if (v && v.codeFontSize !== codeFontSize) nativeAppearance.current.set({ ...v, codeFontSize }); }); });
  const stopErrors = host.on('appearance.error', () => nativeAppearance.error.set('Native appearance reset failed'));
  const stopFonts = host.on('appearance.fonts', payload => {
    const event = nativeFontEvent(payload);
    if (!event || !isAppearanceForeground() || event.hostID !== app.connection()?.id || !app.runtimeScope()) return;
    if (pendingFonts?.generation === epoch() && (event.fontRevision < pendingFonts.event.fontRevision || (event.fontRevision === pendingFonts.event.fontRevision && event.fontTicket < pendingFonts.event.fontTicket))) return;
    pendingFonts = { event, generation: epoch() }; reconcileFontProjection?.();
  });

  let scopeKey: string | undefined, readerKey: string | undefined;
  effect(() => {
    const conn = app.connection(), active = isAppearanceForeground(), receipt = app.runtimeScope(), gen = epoch();
    const scope = conn ? { hostID: conn.id, url: conn.url, generation: gen } : null, admitted = active && !!scope && receipt?.hostID === scope.hostID;
    untracked(() => {
      const nextKey = JSON.stringify(conn ? [conn.id, conn.url, conn.authorizationID, conn.transportID] : null);
      if (scopeKey !== nextKey) { scopeKey = nextKey; readerKey = undefined; activeSync?.setScope(null); activeSync = undefined; }
      const nextReaderKey = admitted ? JSON.stringify([receipt, gen]) : undefined;
      if (!admitted || !scope || !receipt) { readerKey = undefined; writeRevision++; nativeAppearance.saving.set(false); activeSync?.pause(); return; }
      if (!activeSync || readerKey !== nextReaderKey) {
        writeRevision++; nativeAppearance.saving.set(false);
        const req = bindRequest(receipt);
        if (!activeSync) { activeSync = createSync(req); activeSync.setScope(scope); } else activeSync.rebind(false, { scope, ...readers(req) });
        readerKey = nextReaderKey;
      }
    });
    const sync = activeSync, capReader = readerKey;
    if (!admitted || !scope || !sync || !capReader) return;
    const currentReader = () => {
      const s = app.connection();
      return activeSync === sync && readerKey === capReader && isAppearanceForeground() && gen === epoch() && sameRuntimeScope(receipt, app.runtimeScope())
        && s?.id === conn?.id && s?.url === conn?.url && s?.authorizationID === conn?.authorizationID && s?.transportID === conn?.transportID;
    };
    untracked(() => { void sync.refresh(); });
    // Host appearance currently has no settings revision tip. Foreground-only bounded revalidation.
    const timer = setInterval(() => { if (currentReader()) void sync.refresh(); }, 30_000);
    const stop = host.on('runtime.event', payload => { const e = runtimeEventFrom(payload); if (currentReader() && e?.key === 'global' && e.type === 'reconnected') void sync.refresh(); });
    return () => { clearInterval(timer); stop(); };
  });
  cleanup(() => { writeRevision++; nativeAppearance.saving.set(false); mounted = false; refreshAppearance = undefined; reconcileFontProjection = undefined; stopErrors(); stopFonts(); activeSync?.setScope(null); activeSync = undefined; });
  return null;
}

/** Pass as `style={nativeChatTextStyle('markdown')}`; NSH tracks the signal read. */
export function nativeChatTextStyle(role: SemanticTypographyKey | 'user' | 'assistant' | 'composer' = 'markdown'): Omit<TextStyle, 'fontSize' | 'lineHeight'> & { fontSize: number; lineHeight?: number } {
  const v = nativeAppearance.current();
  const style: Omit<TextStyle, 'fontSize' | 'lineHeight'> & { fontSize: number; lineHeight?: number } = nativeTypographyStyle(v, role === 'user' || role === 'assistant' || role === 'composer' ? 'markdown' : role);
  if (role === 'assistant' && v) style.fontFamily = v.assistantFontFamilies[colorScheme()];
  // mobile.css's iOS input zoom floor wins over semantic percentages for composer input.
  if (role === 'composer' && platform?.desktop !== true) { style.fontSize = 16; style.lineHeight = 24; }
  if (v && (role === 'user' || role === 'assistant')) style.color = v.cssVars[colorScheme()][`chat-${role}-foreground`];
  return style;
}

export const nativeChatSurfaceStyle = (role: 'user' | 'assistant'): ViewStyle => { const v = nativeAppearance.current(); return v ? { backgroundColor: v.cssVars[colorScheme()][`chat-${role}`] } : {}; };

/** Code parts only: the caller retains its body typography, colors and metadata. */
export function nativeCodeTextViewStyles(): TextViewStyles {
  const code = nativeChatTextStyle('code');
  return { code, codeBlockCode: { ...code, lineHeight: 20 * (code.fontSize ?? 13) / 13 } };
}
