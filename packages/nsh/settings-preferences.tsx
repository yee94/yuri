import { cleanup, computed, effect, lifecycle, platform, Scroll, signal, Storage, Text, untracked, View, type ScrollRef } from 'nsh';
import { token } from './appearance-colors';
import { Button } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { language, t } from './i18n';
import { text, type Row } from './model';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { nativeAppearance, nativeDensity, refreshNativeAppearance, saveNativeAppearanceMode } from './appearance';
import { nativeAppearanceModeFromSettings } from './appearance-core';
import { settingsObject, settingsRows } from './settings-protocol';
import { confirmDiscardChanges, confirmSettingsAction, createStore, createTimeout, SettingsActionButton, SettingsConfirmButton, SettingsPageActions, SettingsGroup, SettingsRow, SettingsSelect, SettingsSheetLoading, SettingsTextInput, SettingsToggleRow, SettingsValue, settingsPageContent, settingsPageLifetime, settingsPullToRefresh, type SettingsOperation } from './settings-controls';
import { settingsPreferenceFields, settingsPreferencePatch, settingsPreferenceReadbackMatches } from './settings-preferences-core';
import { hasPreferenceChoicePresentation, SettingsPreferenceChoiceField, SettingsPreferenceSegments } from './settings-preferences-fields';
import { createPreferencePreviewVisibility } from './settings-preferences-preview-visibility';
import { SettingsTarget } from './settings-target';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation } from './settings-search-core';
import { CODE_FONT_OPTIONS, DEFAULT_MONO_FONT } from '../ui/src/lib/fontOptions';
import { themes } from '../ui/src/lib/theme/themes';
import { isValidTheme } from '../ui/src/contexts/theme-validation';
import type { Theme } from '../ui/src/types/theme';
import { deviceChatPreferences, deviceChatPreferenceStore } from './settings-preferences-device';
import { isDeviceChatPreference, type DeviceChatPreferences } from './settings-preferences-device-core';
import { app, clearHistoryCache } from './state';
import { openPreferenceReceipt, type PreferenceReceipt } from './settings-preferences-receipt';
import { deviceAppearance, deviceAppearanceError, loadDeviceAppearance, saveDeviceCodeFontSize, saveDeviceEditorFontSize, saveDeviceFileEditorKeymap } from './device-appearance';
import { deviceEditorFontSize, deviceFileEditorKeymap, type DeviceAppearance } from './device-appearance-core';
import { localCompatibilityPreferences } from './local-compatibility-preferences';
import type { IosNativeUiPreference, SidebarBrandPreference, LocalPreferenceOwner } from './local-compatibility-preferences-core';
import { Icon } from './Icon';
import { NativeToast, type ToastMessage } from './error-notice';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';

const isDeviceFontSize = (key: string): key is 'codeFontSize' | 'editorFontSize' => key === 'codeFontSize' || key === 'editorFontSize';
const isDeviceAppearancePreference = (key: string): key is keyof DeviceAppearance => isDeviceFontSize(key) || key === 'fileEditorKeymap';
const isIndependentDevicePreference = (key: string) => isDeviceAppearancePreference(key) || key === 'iosNativeUiEnabled';
const languageLabelKeys = {
  system: 'settings.yuri.visual.option.themeMode.system', en: 'common.language.english', 'zh-CN': 'common.language.simplifiedChinese',
  'zh-TW': 'common.language.traditionalChinese', ja: 'common.language.japanese', ko: 'common.language.korean',
  fr: 'common.language.french', es: 'common.language.spanish', pl: 'common.language.polish', 'pt-BR': 'common.language.brazilianPortuguese', uk: 'common.language.ukrainian',
} as const;
const themeModeItems = () => (['system', 'light', 'dark'] as const).map(value => ({ value, title: t(`settings.yuri.visual.option.themeMode.${value}`) }));
const immediateChatPreferences = new Set(['chatRenderMode', 'messageStreamTransport', 'showAssistantTps']);
// Browser and Capacitor preferences remain editable from their existing search targets.
type PreferenceGroup = { key: string; label?: I18nKey; searchOnly?: boolean; rows: readonly string[] };
const appearanceGroups: readonly PreferenceGroup[] = [
  { key: 'theme', label: 'settings.yuri.visual.section.colorMode', rows: ['theme-mode', 'light-theme', 'dark-theme'] },
  { key: 'ios', searchOnly: true, rows: ['ios-native-ui'] },
  { key: 'localization', label: 'settings.yuri.visual.section.localization', rows: ['language', 'time-format', 'week-start'] },
  { key: 'brand', rows: ['sidebar-brand'] },
  { key: 'pwa-name', searchOnly: true, rows: ['pwa-install-name'] },
  { key: 'pwa-orientation', searchOnly: true, rows: ['pwa-orientation'] },
  { key: 'browser-keyboard', searchOnly: true, rows: ['mobile-keyboard-mode'] },
  { key: 'spacing', label: 'settings.yuri.visual.section.spacingAndLayout', rows: ['code-font', 'font-size', 'code-font-size', 'terminal-font-size', 'editor-font-size', 'spacing-density', 'input-bar-offset'] },
  { key: 'navigation', label: 'settings.yuri.visual.section.navigation', rows: ['file-editor-keymap'] },
  { key: 'privacy', label: 'settings.yuri.visual.section.privacy', rows: ['usage-reports', 'transcript-cache'] },
];
const chatGroups: readonly PreferenceGroup[] = [
  { key: 'transport', label: 'settings.yuri.visual.section.messageStreamTransport', rows: ['message-transport'] },
  { key: 'diff', label: 'settings.yuri.visual.section.diffLayout', rows: ['diff-layout'] },
  { key: 'goal', label: 'settings.yuri.visual.goal.sectionTitle', rows: ['session-goal'] },
  { key: 'assistance', label: 'settings.yuri.visual.section.sessionAssistance', rows: ['session-title-refresh', 'subagent-read-only-banner', 'question-auto-delegate'] },
  { key: 'message', label: 'settings.yuri.visual.section.messageAppearance', rows: ['reasoning-traces', 'collapsible-thinking', 'collapsible-user-messages', 'assistant-tps'] },
  { key: 'composer', label: 'settings.yuri.visual.section.composer', rows: ['follow-up-behavior', 'persist-drafts'] },
];
const resetLabels: Readonly<Partial<Record<string, I18nKey>>> = {
  fontSize: 'settings.yuri.visual.actions.resetFontSizeAria', monoFont: 'settings.yuri.visual.actions.resetCodeFontAria',
  codeFontSize: 'settings.yuri.visual.actions.resetCodeFontSizeAria', terminalFontSize: 'settings.yuri.visual.actions.resetTerminalFontSizeAria',
  editorFontSize: 'settings.yuri.visual.actions.resetEditorFontSizeAria', padding: 'settings.yuri.visual.actions.resetSpacingAria',
  inputBarOffset: 'settings.yuri.visual.actions.resetInputBarOffsetAria', pwaAppName: 'settings.yuri.visual.actions.resetInstallAppNameAria',
  pwaOrientation: 'settings.yuri.visual.actions.resetInstallOrientationAria', mobileKeyboardMode: 'settings.yuri.visual.actions.resetMobileKeyboardModeAria',
};

export function SettingsPreferences(props: SettingsCallbacks & SettingsRoute & { active?: boolean; clearHistoryCache?: () => Promise<void> }) {
  const desktop = nativeAppearance.desktop?.();
  const state = settingsPageLifetime(() => props.active !== false && lifecycle() === 'active');
  // This is the page's mirror of the authorized durable receipt owner, never
  // the replaceable operation lane. No GET can certify an unknown PUT.
  const [s, setS] = createStore({
    settings: {} as Row, changes: {} as Row, pending: null as PreferenceReceipt | null, pendingUnsent: false,
    confirming: false, cacheBusy: false, cacheConfirming: false, immediateFlight: null as { operation: SettingsOperation; queued: Set<string> } | null,
    codeReadBusy: false, codeSaveBusy: false, preferenceSaveBusy: false, operationSaving: null as SettingsOperation | null,
    feedback: null as ToastMessage | null, saved: false, customThemes: [] as Theme[], themeBusy: false, previewVisible: false,
  });
  const edits: Record<string, number> = {};
  let editRevision = 0, savingOperation: { operation: SettingsOperation } | null = null, pageAlive = true, scroll!: ScrollRef;
  const savedTimeout = createTimeout();
  const pageActive = () => pageAlive && props.active !== false && lifecycle() === 'active';
  const clearSaved = () => { savedTimeout.clear(); setS('saved', false); };
  const showSaved = () => { if (!pageActive()) return; setS('saved', true); savedTimeout.schedule(() => setS('saved', false), 1200); };
  const notifyError = (title: string, retry?: () => void) => { if (pageActive()) setS('feedback', { kind: 'error', title, action: retry && { label: t('settings.voice.volcengine.retry'), onPress: retry } }); };
  const saving = () => s.preferenceSaveBusy() || s.operationSaving()?.current() === true || s.cacheBusy();
  effect(() => { if (!pageActive()) untracked(() => { clearSaved(); setS('feedback', null); }); });

  function useLocalOwner<T>(open: (op: SettingsOperation, set: (v: T | null) => void) => LocalPreferenceOwner<T> | null, track?: () => void) {
    const value = signal<T | null>(null), readBusy = signal(false);
    let owner: LocalPreferenceOwner<T> | null = null;
    async function reload() {
      const current = owner;
      if (!current || readBusy() || !state.current()) return;
      readBusy.set(true);
      try { await current.load(); } catch { if (owner === current && state.current()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void reload(); }); }
      finally { if (owner === current) readBusy.set(false); }
    }
    effect(() => {
      const op = state.operation(), active = props.active !== false && lifecycle() === 'active';
      track?.();
      untracked(() => {
        owner?.dispose(); owner = null; value.set(null); readBusy.set(false);
        if (props.page !== 'appearance' || !active || !op?.current()) return;
        owner = open(op, next => value.set(next));
        if (owner) void reload();
      });
    });
    cleanup(() => { owner?.dispose(); owner = null; });
    return { value, readBusy, owner: () => owner, reload };
  }
  const brandTransportID = app.connection()?.transportID ?? null;
  const brand = useLocalOwner<SidebarBrandPreference>((op, set) => {
    const tid = app.connection()?.transportID;
    return !op.scope || !brandTransportID || tid !== brandTransportID ? null : localCompatibilityPreferences.openSidebarBrand({
      windowId: desktop?.windowId, transportID: brandTransportID, expectedHost: op.scope, current: () => pageAlive && op.current(),
      currentHost: desktop?.currentHost ?? app.runtimeScope,
      currentTransportID: desktop?.currentTransportID ?? (() => app.connection()?.transportID ?? null),
    }, set);
  }, () => { app.connection()?.transportID; });
  const ios = useLocalOwner<IosNativeUiPreference>((op, set) => localCompatibilityPreferences.openIosNativeUi({ current: () => pageAlive && op.current(), changed: set }));

  const connection = app.connection();
  let journal = connection?.authorizationID ? openPreferenceReceipt(connection.id, connection.authorizationID) : null;
  const receiptReady = signal(!journal);
  cleanup(() => { pageAlive = false; void journal?.close().catch(() => {}); });
  async function restoreReceipt(retry = false) {
    // A retained navigation page can become active again after another settings
    // page owned this same partition. Reacquire explicitly, never through an old
    // asynchronous continuation or a mutable request proxy.
    if (journal && !journal.current() && connection?.authorizationID) {
      const prev = journal; journal = openPreferenceReceipt(connection.id, connection.authorizationID);
      receiptReady.set(false); void prev.close().catch(() => {});
    }
    if (!journal || receiptReady()) return;
    const captured = journal;
    try { if (retry) await captured.retry(); else await captured.ready; } catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
    if (!pageAlive || journal !== captured || !captured.current()) return;
    const saved = captured.value();
    editRevision = Math.max(editRevision, saved?.revision ?? 0);
    for (const key of Object.keys(s.changes())) edits[key] = ++editRevision;
    const restored = { ...s.changes() };
    for (const [key, val] of Object.entries(saved?.submitted ?? {})) if (!(key in restored)) { restored[key] = val; edits[key] = saved!.edits[key]!; }
    setS({ pending: saved, pendingUnsent: false, changes: restored });
    receiptReady.set(true);
  }

  const navigation = createSettingsTargetNavigation(() => scroll, state.current, () => state.operation()?.current ?? (() => false), androidNavigationHeaderTopInset);
  const fields = settingsPreferenceFields.filter(f => f.page === props.page);
  const validationMessage = (f?: (typeof fields)[number]) => `${f ? t(f.title) : t('common.unavailable')}${f?.kind === 'number' ? `: ${f.min}–${f.max}` : ''}`;
  const reportOperationFailure = (message: string, fallback: string, retry?: () => void) => {
    const known = [t('settings.github.native.unknown'), t('settings.preferences.native.notApplied'), t('chat.chatInput.toast.reloadFailed'), t('settings.voice.volcengine.saveFailed'), ...fields.map(validationMessage)];
    notifyError(known.includes(message) ? message : fallback, retry);
  };
  async function perform(work: (op: SettingsOperation) => Promise<void>, op = state.operation(), saveFlag = false) {
    if (!op?.current() || state.busy()) return;
    if (saveFlag) { clearSaved(); setS({ feedback: null, operationSaving: op }); }
    try {
      await state.perform(work, op);
      if (!op.current() || !state.error()) return;
      const retry = s.pending() || !receiptReady() ? () => { void retryRefresh(); } : !state.ready() ? () => { void load(); } : undefined;
      reportOperationFailure(state.error(), t(saveFlag && !s.pending()?.acknowledged ? 'settings.voice.volcengine.saveFailed' : 'chat.chatInput.toast.reloadFailed'), retry);
    } finally { if (saveFlag && s.operationSaving() === op) setS('operationSaving', null); }
  }

  const initial = (key: string) => {
    if (desktop?.owns(key)) return desktop.preferences()[key] ?? (isDeviceFontSize(key) ? deviceAppearance()?.[key] : fields.find(f => f.key === key)?.initial);
    return key === 'sidebarBrandName' ? brand.value()?.sidebarBrandName : key === 'iosNativeUiEnabled' ? ios.value()?.iosNativeUiEnabled : isDeviceAppearancePreference(key) ? deviceAppearance()?.[key] : isDeviceChatPreference(key) ? deviceChatPreferences()?.[key] : s.settings()[key] ?? fields.find(f => f.key === key)?.initial;
  };
  const value = (key: string) => key in s.changes() ? s.changes()[key] : initial(key);
  const pruneChanges = (keys: Iterable<string>, expected?: Record<string, number>) => {
    const retained = { ...s.changes() };
    for (const key of keys) if (!expected || edits[key] === expected[key]) delete retained[key];
    setS('changes', retained);
  };
  const disabled = () => state.busy() || s.preferenceSaveBusy() || s.confirming() || s.cacheBusy() || s.cacheConfirming() || !receiptReady() || !state.ready();
  const deviceDisabled = () => !state.current() || props.active === false || lifecycle() !== 'active' || s.confirming() || s.cacheBusy() || s.cacheConfirming() || s.preferenceSaveBusy() && savingOperation?.operation === state.operation();
  const fieldDisabled = (key: string) => isIndependentDevicePreference(key) ? deviceDisabled() : !immediateChatPreferences.has(key) ? disabled() : s.immediateFlight()?.operation.current() ? false : !state.current() || !!s.pending() || disabled();
  const hasIndependentDraft = () => Object.keys(s.changes()).some(isIndependentDevicePreference);
  const cacheDisabled = () => state.busy() || s.preferenceSaveBusy() || s.confirming() || s.cacheBusy() || s.cacheConfirming();

  async function reloadDeviceCodeFontSize() {
    if (!pageAlive || props.active === false || !state.current() || s.codeReadBusy() || s.codeSaveBusy()) return;
    setS('codeReadBusy', true);
    try { await loadDeviceAppearance(); } catch { if (state.current()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void reloadDeviceCodeFontSize(); }); }
    finally { if (pageAlive) setS('codeReadBusy', false); }
  }
  async function requestCacheClear() {
    if (!pageActive() || cacheDisabled()) return;
    const clear = props.clearHistoryCache ?? clearHistoryCache;
    setS('cacheConfirming', true);
    try {
      if (!(await confirmSettingsAction({ title: t('settings.yuri.visual.transcriptCache.dialog.title'), description: t('settings.yuri.visual.transcriptCache.dialog.description'), confirmLabel: t('settings.yuri.visual.transcriptCache.action'), confirmId: 'clear', current: () => pageAlive }))) return;
      clearSaved(); setS({ feedback: null, cacheBusy: true });
      // This is one device-local cache operation, independent of Host leases.
      // Its durable cleanup journal and retry belong to the singleton cache.
      await clear(); showSaved();
    } catch { notifyError(t('settings.yuri.visual.transcriptCache.toast.failed'), () => { void requestCacheClear(); }); }
    finally { if (pageAlive) setS({ cacheBusy: false, cacheConfirming: false }); }
  }
  function update(key: string, next: unknown) {
    if (fieldDisabled(key)) return;
    const immediate = immediateChatPreferences.has(key) ? state.operation() : null;
    if (immediate && next === value(key)) return;
    if (key === 'iosNativeUiEnabled' && (!ios.value() || ios.readBusy() || !state.current())) return;
    if (key === 'sidebarBrandName' && (!brand.owner()?.snapshot() || brand.readBusy() || !state.current())) return;
    if (isDeviceAppearancePreference(key) && (props.active === false || !state.current() || !deviceAppearance() || s.codeReadBusy())) return;
    clearSaved(); edits[key] = ++editRevision;
    const retained = { ...s.changes() };
    if (next === initial(key) && !(key in (s.pending()?.patch ?? {}))) delete retained[key]; else retained[key] = next;
    setS('changes', retained);
    if (immediate) void submitImmediatePreference(immediate, key);
  }
  async function back(op: SettingsOperation | null = state.operation()) {
    if (!op?.current() || state.busy() || s.confirming() || s.cacheBusy() || s.cacheConfirming() || s.codeSaveBusy() || s.preferenceSaveBusy()) return;
    setS('confirming', true);
    try {
      await restoreReceipt();
      let receipt = s.pending();
      if (receipt) {
        const captured = journal;
        if (!captured) throw new Error('preference-receipt-authorization-required');
        // Leaving is not discarding: transfer the original operation/revisions
        // durably before asking about unrelated unsent edits or popping.
        if (s.pendingUnsent()) { await clearUnsent(receipt, captured); receipt = s.pending(); } else await captured.handoff(receipt);
        if (journal !== captured || !captured.current()) throw new Error('preference-receipt-retired');
      }
      if (!op.current()) return;
      if (!Object.keys(s.changes()).some(key => !receipt || edits[key] !== receipt.edits[key]) || await confirmDiscardChanges({ current: op.current })) props.onBack();
    } catch { if (op.current()) { state.error.set(t('settings.voice.volcengine.saveFailed')); notifyError(state.error(), () => { void back(); }); } }
    finally { if (pageAlive) setS('confirming', false); }
  }
  effect(() => {
    const blocked = state.busy() || s.confirming() || s.cacheBusy() || s.cacheConfirming() || s.codeSaveBusy() || s.preferenceSaveBusy() || !receiptReady() || !!s.pending() || Object.keys(s.changes()).length > 0;
    untracked(() => props.onCollectionNavigation?.({ blocked, back: () => { void back(); } }));
  });

  async function clearUnsent(receipt: PreferenceReceipt, captured: NonNullable<typeof journal>) {
    if (journal !== captured || !s.pendingUnsent()) throw new Error(t('settings.voice.volcengine.saveFailed'));
    try { await captured.cancelUnsent(receipt); } catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
    if (!pageAlive || journal !== captured || !captured.current() || s.pending() !== receipt) return;
    // Durable cleanup succeeded for this owner-proven unsent attempt. Keep all
    // submitted/newer edits; the next explicit Save may create a new operation.
    setS({ pending: null, pendingUnsent: false }); state.error.set(''); state.notice.set('');
  }
  async function refreshCommitted(op: SettingsOperation, snapshot?: Row, notify = true) {
    const receipt = s.pending(), captured = journal;
    if (receipt && s.pendingUnsent()) { if (!captured) throw new Error(t('settings.voice.volcengine.saveFailed')); await clearUnsent(receipt, captured); return; }
    const confirmed = snapshot ?? settingsObject(await op.request('/api/config/settings'));
    if (!op.current()) return;
    if (receipt?.acknowledged && !settingsPreferenceReadbackMatches(receipt.patch, confirmed)) throw new Error(t('settings.preferences.native.notApplied'));
    setS('settings', confirmed); state.ready.set(true);
    await (desktop?.refresh ?? refreshNativeAppearance)(receipt?.acknowledged ? () => op.current() && s.pending() === receipt && journal === captured && captured?.current() === true : undefined);
    if (!op.current()) return;
    // Appearance reports failures through its signal as well as rejected calls.
    if ((desktop ?? nativeAppearance).error()) throw new Error(t('chat.chatInput.toast.reloadFailed'));
    if (receipt && !receipt.acknowledged) throw new Error(t('settings.github.native.unknown'));
    if (s.pending() !== receipt) return;
    if (receipt) {
      if (!captured?.current() || journal !== captured) throw new Error(t('settings.voice.volcengine.saveFailed'));
      if (captured.value()) {
        await captured.confirm(receipt);
        if (!op.current() || journal !== captured || !captured.current()) return;
        await captured.clear(receipt);
        if (!op.current() || journal !== captured || !captured.current()) return;
      }
      pruneChanges(Object.keys(receipt.submitted), receipt.edits);
    }
    setS('pending', null);
    if (notify) { state.notice.set(t('filesView.editor.saved')); showSaved(); }
  }
  const retryRefresh = () => perform(async op => { await restoreReceipt(true); await refreshCommitted(op); }, state.operation(), true);
  const retryAppearance = () => perform(async op => { await (desktop?.refresh ?? refreshNativeAppearance)(); if (op.current() && (desktop ?? nativeAppearance).error()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void retryAppearance(); }); });

  async function dispatchPreferences(op: SettingsOperation, patch: Row, submitted: Row = {}): Promise<Row> {
    if (s.pending()) throw new Error(t('settings.github.native.unknown'));
    const captured = journal;
    if (!captured?.current()) throw new Error(t('common.unavailable'));
    const receipt: PreferenceReceipt = { acknowledged: false, patch: { ...patch }, submitted: { ...submitted }, edits: Object.fromEntries(Object.keys(submitted).map(k => [k, edits[k]])), revision: editRevision };
    // Register before dispatch; a lease change may hide even a successful ACK.
    setS({ pending: receipt, pendingUnsent: true });
    try { await captured.prepare(receipt); } catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
    if (!op.current() || !pageAlive || journal !== captured || !captured.current()) return {};
    captured.enterPut(receipt); setS('pendingUnsent', false);
    let response: Row;
    try { response = await op.transaction('/api/config/settings', 'PUT', patch); }
    // The route has no durable operation receipt or atomic reject contract.
    // Even an error may follow a committed persist, so retain the unknown.
    catch { throw new Error(t('settings.github.native.unknown')); }
    if (!op.current() || s.pending() !== receipt || journal !== captured || !captured.current()) return response;
    receipt.acknowledged = true; setS('pending', { ...receipt });
    await captured.confirm(receipt);
    return response;
  }
  async function writePreferences(op: SettingsOperation, patch: Row, submitted: Row = {}, notify = true) {
    if (s.pending()) { await refreshCommitted(op, undefined, notify); return; }
    await dispatchPreferences(op, patch, submitted);
    if (op.current()) await refreshCommitted(op, undefined, notify);
  }
  async function submitImmediatePreference(op: SettingsOperation, key: string) {
    if (!op.current()) return;
    const existing = s.immediateFlight();
    if (existing?.operation === op) { existing.queued.add(key); return; }
    const flight = { operation: op, queued: new Set([key]) };
    setS('immediateFlight', flight);
    await perform(async () => {
      let wrote = false;
      try {
        // Each activation queues only its own field. A newer value can replace
        // an unsent edit, but only a confirmed receipt admits the next PUT.
        for (const field of flight.queued) {
          if (!op.current() || s.pending()) break;
          flight.queued.delete(field);
          if (!(field in s.changes())) continue;
          const next = s.changes()[field];
          if (next === initial(field)) { pruneChanges([field]); continue; }
          await writePreferences(op, settingsPreferencePatch({ [field]: next }), { [field]: next }, false);
          wrote = true;
        }
        if (wrote && op.current() && !s.pending()) { state.notice.set(t('filesView.editor.saved')); showSaved(); }
      } finally {
        // Failed or retired flights leave unsent edits in the normal draft.
        if (s.immediateFlight() === flight) setS('immediateFlight', null);
      }
    }, op, true);
  }
  async function loadThemes(op: SettingsOperation | null = state.operation()) {
    if (!op?.current() || s.themeBusy()) return;
    setS('themeBusy', true);
    try {
      const rows: unknown[] = settingsRows(settingsObject(await op.request('/api/config/themes')).themes);
      const valid = rows.filter(isValidTheme);
      if (valid.length !== rows.length) throw new Error('Invalid theme catalog');
      if (op.current()) setS('customThemes', valid);
    } catch { if (op.current()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void loadThemes(); }); }
    finally { if (op.current()) setS('themeBusy', false); }
  }
  function refreshFromPull() {
    const recover = !!s.pending() || !receiptReady() && state.ready();
    if (recover) void retryRefresh(); else if (!state.ready()) void load();
    if (props.page !== 'appearance') return;
    if (state.ready() && !recover) { void loadThemes(); if (nativeAppearance.error()) void retryAppearance(); }
    if (deviceAppearanceError()) void reloadDeviceCodeFontSize();
    if (!brand.value()) void brand.reload();
    if (!ios.value()) void ios.reload();
  }
  async function load(op: SettingsOperation | null = state.operation()) {
    if (!op?.current()) return;
    // Delegate cold reads to the existing singleton. The appearance root still
    // owns projection into native consumers; no second device store is created.
    if (props.page === 'appearance' && !deviceAppearance() && !deviceAppearanceError()) void reloadDeviceCodeFontSize();
    await perform(async captured => {
      if (props.page === 'chat') await deviceChatPreferenceStore.load();
      const result = settingsObject(await captured.request('/api/config/settings'));
      if (!captured.current()) return;
      setS('settings', result); state.ready.set(true);
      await restoreReceipt();
      if (s.pending()) await refreshCommitted(captured, result);
    }, op);
    if (props.page === 'appearance' && state.ready()) await loadThemes(op);
  }
  effect(() => { const op = state.operation(), active = props.active !== false && lifecycle() === 'active'; untracked(() => { if (active && op?.current()) void load(op); }); });
  state.observeOperation(() => { setS({ immediateFlight: null, themeBusy: false, confirming: false, feedback: null }); clearSaved(); });
  effect(() => { if (deviceAppearanceError() === 'device-appearance-read-failed') untracked(() => { if (props.page === 'appearance' && state.current() && !s.codeReadBusy()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void reloadDeviceCodeFontSize(); }); }); });
  effect(() => { if (nativeAppearance.error()) untracked(() => { if (props.page === 'appearance' && state.current() && !state.busy()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void retryAppearance(); }); }); });

  async function save(op: SettingsOperation | null = state.operation()) {
    if (!op?.current() || s.preferenceSaveBusy() || s.codeSaveBusy()) return;
    const hostAdmitted = !disabled();
    if (!hostAdmitted && (deviceDisabled() || !hasIndependentDraft())) return;
    const capturedSave = { operation: op };
    savingOperation = capturedSave; setS({ preferenceSaveBusy: true, feedback: null }); clearSaved();
    const work = async (lane: SettingsOperation) => {
      if (!lane.current()) return;
      let patch: Row;
      const deviceValues: Partial<DeviceAppearance> = {};
      const snapshot = Object.fromEntries(Object.entries(s.changes()).filter(([k]) => hostAdmitted || isIndependentDevicePreference(k))), submittedEdits = { ...edits };
      const local = Object.fromEntries(Object.entries(snapshot).filter(([k]) => isDeviceChatPreference(k))) as Partial<DeviceChatPreferences>;
      try {
        if ('codeFontSize' in snapshot) {
          const raw = snapshot.codeFontSize, n = Number(raw);
          if (!deviceAppearance() || (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) || !Number.isInteger(n) || n < 50 || n > 200) throw new Error('codeFontSize');
          deviceValues.codeFontSize = n;
        }
        if ('editorFontSize' in snapshot) {
          const raw = snapshot.editorFontSize;
          if (!deviceAppearance() || (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) || !Number.isFinite(Number(raw))) throw new Error('editorFontSize');
          deviceValues.editorFontSize = deviceEditorFontSize(Number(raw));
        }
        if ('fileEditorKeymap' in snapshot) {
          if (!deviceAppearance() || (snapshot.fileEditorKeymap !== 'default' && snapshot.fileEditorKeymap !== 'vim')) throw new Error('fileEditorKeymap');
          deviceValues.fileEditorKeymap = deviceFileEditorKeymap(snapshot.fileEditorKeymap);
        }
        // A pending Host operation admits only its recovery lane. Device-local
        // edits remain independently saveable, never part of its receipt/PUT.
        if ('iosNativeUiEnabled' in snapshot && (!ios.owner()?.snapshot() || typeof snapshot.iosNativeUiEnabled !== 'boolean')) throw new Error('iosNativeUiEnabled');
        if ('sidebarBrandName' in snapshot && (!brand.owner()?.snapshot() || typeof snapshot.sidebarBrandName !== 'string')) throw new Error('sidebarBrandName');
        patch = !hostAdmitted || s.pending() ? {} : settingsPreferencePatch(Object.fromEntries(Object.entries(snapshot).filter(([k]) => k !== 'sidebarBrandName' && k !== 'iosNativeUiEnabled' && !isDeviceChatPreference(k) && !isDeviceAppearancePreference(k))));
      } catch (failure) { throw new Error(validationMessage(fields.find(item => item.key === (failure instanceof Error ? failure.message : '')))); }
      if (desktop) {
        const visual = Object.fromEntries(Object.entries({ ...patch, ...deviceValues }).filter(([key]) => desktop.owns(key)));
        const keys = Object.keys(visual);
        if (keys.length) {
          await desktop.save(visual, lane.current);
          if (!lane.current()) return;
          pruneChanges(keys, submittedEdits);
          for (const key of keys) delete patch[key];
        }
      }
      for (const key of ['codeFontSize', 'editorFontSize', 'fileEditorKeymap'] as const) {
        if (desktop?.owns(key)) continue;
        if (deviceValues[key] === undefined) continue;
        setS('codeSaveBusy', true);
        try { if (key === 'fileEditorKeymap') await saveDeviceFileEditorKeymap(deviceValues[key]!); else await (key === 'codeFontSize' ? saveDeviceCodeFontSize : saveDeviceEditorFontSize)(deviceValues[key]!); }
        catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
        finally { if (pageAlive) setS('codeSaveBusy', false); }
        if (!pageAlive) return;
        pruneChanges([key], submittedEdits);
        // Device success survives a lease change; the old captured Host lane
        // must never dispatch its mixed Host patch on the renewed connection.
        if (!lane.current()) return;
      }
      if (Object.keys(local).length) { await deviceChatPreferenceStore.save(local); if (!lane.current()) return; pruneChanges(Object.keys(local), submittedEdits); }
      const saveCompat = async <T extends Row>(key: string, currentOwner: () => LocalPreferenceOwner<T> | null, payload: T | null, extraGuard = () => true) => {
        if (!(key in snapshot)) return true;
        const owner = currentOwner();
        if (!owner || !payload) throw new Error(t('settings.voice.volcengine.saveFailed'));
        try { await owner.save(payload); } catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
        if (!lane.current() || currentOwner() !== owner || !extraGuard()) return false;
        pruneChanges([key], submittedEdits); return true;
      };
      if (!await saveCompat('iosNativeUiEnabled', ios.owner, typeof snapshot.iosNativeUiEnabled === 'boolean' ? { iosNativeUiEnabled: snapshot.iosNativeUiEnabled } : null)) return;
      if (!await saveCompat('sidebarBrandName', brand.owner, typeof snapshot.sidebarBrandName === 'string' ? { sidebarBrandName: snapshot.sidebarBrandName } : null, () => (desktop ? desktop.currentTransportID() : app.connection()?.transportID) === brandTransportID)) return;
      if (!hostAdmitted) { showSaved(); return; }
      if (savingOperation === capturedSave) { setS('preferenceSaveBusy', false); savingOperation = null; }
      if (s.pending()) { await refreshCommitted(lane); return; }
      if (!Object.keys(patch).length) { if (!Object.keys(s.changes()).length) { state.notice.set(t('filesView.editor.saved')); showSaved(); } return; }
      await writePreferences(lane, patch, Object.fromEntries(Object.keys(patch).map(k => [k, snapshot[k]])));
    };
    try { if (hostAdmitted) await perform(work, op, true); else await work(op); }
    catch (failure) { if (op.current()) reportOperationFailure(failure instanceof Error ? failure.message : '', t('settings.voice.volcengine.saveFailed')); }
    finally { if (savingOperation === capturedSave) { if (pageAlive) setS('preferenceSaveBusy', false); savingOperation = null; } }
  }

  const buildThemeItems = (variant: 'light' | 'dark') => [...new Map([...themes, ...s.customThemes()].map(theme => [theme.metadata.id, theme])).values()]
    .filter(theme => theme.metadata.variant === variant).sort((a, b) => a.metadata.name.localeCompare(b.metadata.name))
    .map(({ metadata }) => { const suffix = variant === 'light' ? ' Light' : ' Dark'; return { value: metadata.id, title: metadata.name.endsWith(suffix) ? metadata.name.slice(0, -suffix.length) : metadata.name }; });
  const lightThemeItems = computed(() => buildThemeItems('light'));
  const darkThemeItems = computed(() => buildThemeItems('dark'));
  const themeItems = (variant: 'light' | 'dark') => (variant === 'light' ? lightThemeItems() : darkThemeItems());
  const themeValue = (variant: 'light' | 'dark') => nativeAppearance.current()?.themeIDs[variant] || text((desktop ? desktop.preferences() : s.settings())[variant === 'light' ? 'lightThemeId' : 'darkThemeId']);
  const selectTheme = (variant: 'light' | 'dark', id: string, op: SettingsOperation | null = state.operation()) => !op?.current() || disabled() ? Promise.resolve() : perform(async lane => {
    if (s.pending()) { await refreshCommitted(lane); return; }
    if (!themeItems(variant).some(i => i.value === id)) return;
    if (desktop) {
      await desktop.save({ [variant === 'light' ? 'lightThemeId' : 'darkThemeId']: id }, lane.current);
      if (lane.current()) showSaved();
      return;
    }
    const cur = settingsObject(await lane.request('/api/config/settings'));
    if (!lane.current()) return;
    await writePreferences(lane, { [variant === 'light' ? 'lightThemeId' : 'darkThemeId']: id, ...(nativeAppearanceModeFromSettings(cur) === variant ? { themeId: id, themeVariant: variant } : {}) });
  }, op, true);
  const selectThemeMode = (next: string) => disabled() ? Promise.resolve() : perform(async lane => {
    if ((next !== 'system' && next !== 'light' && next !== 'dark')) return;
    if (s.pending()) { await refreshCommitted(lane); return; }
    try {
      if (desktop) {
        await desktop.saveMode(next, lane.current);
        if (lane.current()) showSaved();
        return;
      }
      await saveNativeAppearanceMode(next, lane.current, (p, m, b) => p === '/api/config/settings' && m?.toUpperCase() === 'PUT' ? dispatchPreferences(lane, settingsObject(b)) : lane.request(p, m, b));
    } catch (failure) { if (s.pending() && !s.pendingUnsent() && !s.pending()!.acknowledged) throw new Error(t('settings.github.native.unknown')); throw failure; }
    if (lane.current() && s.pending()) await refreshCommitted(lane);
    if (lane.current()) props.onAppearanceChange?.(next);
  }, state.operation(), true);

  const isDesktop = () => platform?.desktop === true;
  const groups: readonly PreferenceGroup[] = props.page === 'appearance' ? appearanceGroups : chatGroups;
  const visibleRows = (g: PreferenceGroup) => g.rows.map(r => `${props.page}.${r}`).filter(id => {
    if (g.searchOnly && props.target !== id) return false;
    if (id === 'chat.collapsible-thinking' && value('showReasoningTraces') !== true && props.target !== id) return false;
    if (
      isDesktop() &&
      (id === 'appearance.theme-mode' ||
        id === 'appearance.light-theme' ||
        id === 'appearance.dark-theme' ||
        id === 'appearance.language')
    ) return true;
    return state.ready() || !!fields.find(f => f.id === id && isIndependentDevicePreference(f.key));
  });
  const fieldUnavailable = (key: string) => fieldDisabled(key) || (isDeviceAppearancePreference(key) && (!deviceAppearance() || s.codeReadBusy())) || (key === 'sidebarBrandName' && (!brand.owner()?.snapshot() || brand.readBusy())) || (key === 'iosNativeUiEnabled' && (!ios.value() || ios.readBusy()));
  const fieldDescription = (f: (typeof fields)[number]) => f.description ? t(f.description) : undefined;
  const outsideDescription = (g: PreferenceGroup) => g.key === 'pwa-orientation' || g.key === 'browser-keyboard';
  const groupDescription = (g: PreferenceGroup) => { if (!outsideDescription(g)) return undefined; const f = fields.find(item => item.id === `appearance.${g.rows[0]}`); return f && fieldDescription(f); };
  const previewVisibility = createPreferencePreviewVisibility(visible => setS('previewVisible', visible));
  const recovering = () => !!s.pending() && !hasIndependentDraft();
  const saveDisabled = () => recovering() ? !state.current() || disabled() : !Object.keys(s.changes()).length || disabled() && (deviceDisabled() || !hasIndependentDraft());

  return <View class="flex-1"><Scroll ref={scroll} onLayout={previewVisibility.onViewportLayout} onScroll={e => { navigation.onScroll(e); previewVisibility.onScroll(e); }} class="flex-1" contentStyle={settingsPageContent()} onScrollDragEnd={settingsPullToRefresh(refreshFromPull)}>
    <If when={!isDesktop() || !saveDisabled() || saving() || s.saved()}>
      <SettingsPageActions register={props.registerHeader}><SettingsConfirmButton inNavigationBar={!!props.registerHeader} testID="settings-preferences-save"
        label={t(recovering() ? 'settings.voice.volcengine.retry' : 'settings.plugins.page.action.save')} icon={recovering() ? 'refresh' : 'check'} status={saving() ? 'saving' : s.saved() ? 'saved' : undefined}
        disabled={saveDisabled()}
        onPress={() => { if (recovering()) void retryRefresh(); else void save(); }} /></SettingsPageActions>
    </If>
    {/* The preview anchor measures its position in Scroll content coordinates. */}
    <Each of={state.ready() ? fields.filter(f => f.id === 'chat.render-mode') : []}>{field =>
      <SettingsTarget id={field().id} target={props.target} onReveal={node => { void navigation.reveal(node); }} onLayout={previewVisibility.onFieldLayout}>
        <If when={isDesktop()} else={
          <SettingsGroup testID="settings-preferences-group-render" label={t(field().title)}>
            <SettingsPreferenceChoiceField field={field()} value={value(field().key)} previewVisible={s.previewVisible()} active={props.active !== false && state.current()} disabled={fieldUnavailable(field().key) || !state.current()} onChange={next => { if (state.current() && !fieldUnavailable(field().key)) update(field().key, next); }} />
          </SettingsGroup>
        }>
          <View testID="settings-preferences-group-render" class="flex-col min-w-0" style={nativeDensity().settings.group}>
            <Text class="text-xs" style={{ ...nativeDensity().settings.groupCaption, color: token('muted-foreground') }}>{t(field().title)}</Text>
            <SettingsPreferenceChoiceField field={field()} value={value(field().key)} previewVisible={s.previewVisible()} active={props.active !== false && state.current()} disabled={fieldUnavailable(field().key) || !state.current()} onChange={next => { if (state.current() && !fieldUnavailable(field().key)) update(field().key, next); }} />
          </View>
        </If>
      </SettingsTarget>
    }</Each>
    <Each of={groups} key={g => g.key}>{group => <If when={visibleRows(group()).length > 0}>
      <SettingsGroup testID={`settings-preferences-group-${group().key}`} label={group().label ? t(group().label!) : undefined} description={groupDescription(group())}
        actions={group().key === 'theme' ? <>
          <If when={isDesktop()}>
            <Button
              testID="settings-reload-themes"
              disabled={s.themeBusy()}
              class="h-6 px-1.5 rounded-md disabled:opacity-40 flex-row items-center gap-1" hoverStyle={{ backgroundColor: token('accent') }} activeStyle={{ backgroundColor: token('accent') }}
              onPress={() => { void loadThemes(); }}
            >
              <Text class="text-xs" style={{ color: token('muted-foreground'), textDecorationLine: 'underline' }}>
                {t(s.themeBusy() ? 'settings.yuri.visual.actions.reloadingThemes' : 'settings.yuri.visual.actions.reloadThemes')}
              </Text>
            </Button>
          </If>
          <Button accessibilityLabel={t('settings.yuri.visual.field.themeImportInfoAria')} hoverStyle={{ backgroundColor: token('accent') }} class={isDesktop() ? 'h-6 w-6 items-center justify-center rounded-md' : 'size-9 items-center justify-center rounded-full'} activeStyle={{ backgroundColor: token('accent') }}
            onPress={() => { void showNativeConfirm({ title: t('settings.yuri.visual.field.themeImportInfoAria'), description: t('settings.yuri.visual.field.themeImportInfoTooltip'), actions: [{ id: 'close', label: t('dialog.common.actions.close'), role: 'cancel' }] }); }}>
            <Icon name="information" size={isDesktop() ? 13 : 14} color={isDesktop() ? token('muted-foreground') : undefined} />
          </Button>
        </> : undefined}>
        <Each of={visibleRows(group())} key={id => id}>{(id, index) => <SettingsTarget id={id()} target={props.target} onReveal={node => { void navigation.reveal(node); }}>
          <If when={id() === 'appearance.theme-mode'}><SettingsRow label={t('settings.yuri.visual.field.themeMode')}>
            <SettingsPreferenceSegments label={t('settings.yuri.visual.field.themeMode')} value={desktop?.mode() ?? nativeAppearance.current()?.mode ?? nativeAppearanceModeFromSettings(s.settings())} disabled={disabled() || nativeAppearance.saving()} items={themeModeItems()} testID="settings-theme-mode" onChange={next => { void selectThemeMode(next); }} />
          </SettingsRow></If>
          <If when={id() === 'appearance.language'}><SettingsRow label={t('settings.appearance.language.label')} description={t('settings.appearance.language.description')}>
            <SettingsSelect label={t('settings.appearance.language.select')} value={language()} items={Object.entries(languageLabelKeys).map(([val, k]) => ({ value: val, title: t(k) }))} disabled={disabled()}
              onChange={next => {
                if (disabled() || next === language()) return;
                void perform(async op => {
                  if (desktop) await desktop.save({ language: next }, op.current);
                  else {
                    await Storage.setItem('language', next);
                    if (op.current()) language.set(next);
                  }
                  if (op.current()) showSaved();
                }, state.operation(), true);
              }} />
          </SettingsRow></If>
          <Each of={(['light', 'dark'] as const).filter(v => id() === `appearance.${v}-theme`)}>{variant => <SettingsRow separated label={t(variant() === 'light' ? 'settings.yuri.visual.field.lightTheme' : 'settings.yuri.visual.field.darkTheme')}>
            <SettingsSelect testID={`settings-theme-${variant()}`} searchable label={t(variant() === 'light' ? 'settings.yuri.visual.field.selectLightThemeAria' : 'settings.yuri.visual.field.selectDarkThemeAria')} value={themeValue(variant())} items={themeItems(variant())} disabled={disabled() || s.themeBusy() || nativeAppearance.saving()} onChange={next => { void selectTheme(variant(), next); }} />
          </SettingsRow>}</Each>
          <Each of={fields.filter(f => f.id === id())}>{field => <>
            <If when={field().consumer === 'device-cache'}><SettingsRow separated={index() > 0} label={t(field().title)} description={t('settings.yuri.visual.transcriptCache.description')}>
              <SettingsActionButton testID="settings-transcript-cache-clear" label={t('settings.yuri.visual.transcriptCache.action')} disabled={cacheDisabled()} onPress={() => { void requestCacheClear(); }} />
            </SettingsRow></If>
            <If when={field().consumer !== 'device-cache' && !hasPreferenceChoicePresentation(field().key)}>
              <If when={field().kind === 'boolean' && (field().key !== 'iosNativeUiEnabled' || !!ios.value())} else={
                <SettingsRow label={t(field().title)} description={outsideDescription(group()) ? undefined : fieldDescription(field())} separated={index() > 0}>
                  <If when={!!field().options || field().key === 'monoFont'}>
                    <SettingsSelect label={t(field().title)} value={text(value(field().key)) || (field().key === 'monoFont' ? DEFAULT_MONO_FONT : '')} items={field().key === 'monoFont' ? CODE_FONT_OPTIONS.map(o => ({ value: o.id, title: o.label })) : (field().options ?? []).map(o => ({ value: o.value, title: t(o.title) }))} disabled={fieldUnavailable(field().key)} onChange={next => update(field().key, next)} />
                  </If>
                  <If when={field().kind !== 'boolean' && !field().options && field().key !== 'monoFont' && (field().key !== 'sidebarBrandName' || !!brand.value())}>
                    <View class="shrink min-w-0" style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                      <SettingsTextInput testID={`settings-basics-${field().key}`} accessibilityLabel={t(field().title)} accessibilityDescription={field().kind === 'number' ? `${field().min}–${field().max}` : undefined} keyboardType={field().kind === 'number' ? 'decimal-pad' : undefined} suffix={isDesktop() && (field().key === 'codeFontSize' || field().key === 'fontSize') ? '%' : undefined} inputStyle={isDesktop() && field().kind === 'number' ? { width: field().key === 'codeFontSize' || field().key === 'fontSize' ? 76 : 68 } : undefined} autoCapitalize="none" autoCorrect={false} value={value(field().key) === undefined ? '' : String(value(field().key))} placeholder={isDeviceFontSize(field().key) && !deviceAppearance() && !s.codeReadBusy() ? '—' : undefined} disabled={fieldUnavailable(field().key)} onChange={next => update(field().key, next)} />
                      <If when={!isDesktop() && (field().key === 'codeFontSize' || field().key === 'fontSize')}>
                        <Text class="shrink-0 text-xs" style={{ color: token('muted-foreground'), numberOfLines: 1 }}>%</Text>
                      </If>
                    </View>
                  </If>
                  <If when={field().key === 'sidebarBrandName' && !brand.value() && !brand.readBusy() || field().key === 'iosNativeUiEnabled' && !ios.value() && !ios.readBusy()}><SettingsValue>—</SettingsValue></If>
                  <If when={field().kind !== 'boolean' && !!resetLabels[field().key]}>
                    <Button testID={`settings-reset-${field().key}`} accessibilityLabel={t(resetLabels[field().key] ?? 'settings.common.actions.reset')} hoverStyle={{ backgroundColor: token('accent') }} class={isDesktop() ? 'h-7 w-7 shrink-0 items-center justify-center rounded-md disabled:opacity-40' : 'size-9 shrink-0 items-center justify-center rounded-full disabled:opacity-40'} activeStyle={{ backgroundColor: token('accent') }} disabled={fieldUnavailable(field().key)} onPress={() => update(field().key, field().key === 'monoFont' ? DEFAULT_MONO_FONT : field().initial)}><Icon name="restart" size={isDesktop() ? 13 : 14} /></Button>
                  </If>
                </SettingsRow>
              }>
                <SettingsToggleRow testID={`settings-preference-${field().key}`} label={t(field().title)} description={fieldDescription(field())} separated={index() > 0} checked={value(field().key) === true} disabled={fieldUnavailable(field().key)} onChange={next => update(field().key, next)} />
              </If>
            </If>
            <If when={hasPreferenceChoicePresentation(field().key)}>
              <SettingsPreferenceChoiceField field={field()} value={value(field().key)} separated={index() > 0} disabled={fieldUnavailable(field().key) || props.active === false || !state.current()} onChange={next => { if (props.active !== false && state.current() && !fieldUnavailable(field().key)) update(field().key, next); }} />
            </If>
          </>}</Each>
        </SettingsTarget>}</Each>
      </SettingsGroup>
    </If>}</Each>
  </Scroll><If when={state.busy() && !state.ready() && !saving()}><SettingsSheetLoading active={pageActive()} /></If>
    <NativeToast testID="settings-preferences-feedback" message={s.feedback()} active={pageActive()} topInset={androidNavigationHeaderTopInset()} />
  </View>;
}
