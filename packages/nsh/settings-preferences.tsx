import { cleanup, effect, lifecycle, Scroll, signal, Storage, Text, untracked, View, type ScrollRef } from 'nsh';
import { Button } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { language, t } from './i18n';
import { text, type Row } from './model';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { nativeAppearance, nativeDensity, refreshNativeAppearance, saveNativeAppearanceMode } from './appearance';
import { nativeAppearanceModeFromSettings } from './appearance-core';
import { settingsObject, settingsRows } from './settings-protocol';
import { SettingsConfirmButton, SettingsPageActions, SettingsGroup, SettingsRow, SettingsSelect, SettingsSheetLoading, SettingsTextInput, SettingsToggleRow, SettingsValue, settingsAction, settingsPageContent, settingsPageLifetime, settingsPullToRefresh, type SettingsOperation } from './settings-controls';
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
  system: 'settings.yuri.visual.option.themeMode.system',
  en: 'common.language.english',
  'zh-CN': 'common.language.simplifiedChinese',
  'zh-TW': 'common.language.traditionalChinese',
  ja: 'common.language.japanese',
  ko: 'common.language.korean',
  fr: 'common.language.french',
  es: 'common.language.spanish',
  pl: 'common.language.polish',
  'pt-BR': 'common.language.brazilianPortuguese',
  uk: 'common.language.ukrainian',
} as const;

const themeModeItems = () => (['system', 'light', 'dark'] as const).map(value => ({ value, title: t(`settings.yuri.visual.option.themeMode.${value}`) }));
const immediateChatPreferences = new Set(['chatRenderMode', 'messageStreamTransport', 'showAssistantTps']);
// Browser and Capacitor preferences remain editable from their existing search targets.
const appearanceGroups = [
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
] satisfies readonly PreferenceGroup[];
const chatGroups = [
  { key: 'transport', label: 'settings.yuri.visual.section.messageStreamTransport', rows: ['message-transport'] },
  { key: 'diff', label: 'settings.yuri.visual.section.diffLayout', rows: ['diff-layout'] },
  { key: 'goal', label: 'settings.yuri.visual.goal.sectionTitle', rows: ['session-goal'] },
  { key: 'assistance', label: 'settings.yuri.visual.section.sessionAssistance', rows: ['session-title-refresh', 'subagent-read-only-banner', 'question-auto-delegate'] },
  { key: 'message', label: 'settings.yuri.visual.section.messageAppearance', rows: ['reasoning-traces', 'collapsible-thinking', 'collapsible-user-messages', 'assistant-tps'] },
  { key: 'composer', label: 'settings.yuri.visual.section.composer', rows: ['follow-up-behavior', 'persist-drafts'] },
] satisfies readonly PreferenceGroup[];
type PreferenceGroup = { key: string; label?: I18nKey; searchOnly?: boolean; rows: readonly string[] };

const resetLabels: Readonly<Partial<Record<string, I18nKey>>> = {
  fontSize: 'settings.yuri.visual.actions.resetFontSizeAria',
  monoFont: 'settings.yuri.visual.actions.resetCodeFontAria',
  codeFontSize: 'settings.yuri.visual.actions.resetCodeFontSizeAria',
  terminalFontSize: 'settings.yuri.visual.actions.resetTerminalFontSizeAria',
  editorFontSize: 'settings.yuri.visual.actions.resetEditorFontSizeAria',
  padding: 'settings.yuri.visual.actions.resetSpacingAria',
  inputBarOffset: 'settings.yuri.visual.actions.resetInputBarOffsetAria',
  pwaAppName: 'settings.yuri.visual.actions.resetInstallAppNameAria',
  pwaOrientation: 'settings.yuri.visual.actions.resetInstallOrientationAria',
  mobileKeyboardMode: 'settings.yuri.visual.actions.resetMobileKeyboardModeAria',
};

export function SettingsPreferences(props: SettingsCallbacks & SettingsRoute & { active?: boolean; clearHistoryCache?: () => Promise<void> }) {
  const state = settingsPageLifetime(() => props.active !== false && lifecycle() === 'active'), settings = signal<Row>({}), changes = signal<Row>({});
  type Receipt = PreferenceReceipt;
  // This is the page's mirror of the authorized durable receipt owner, never
  // the replaceable operation lane. No GET can certify an unknown PUT.
  const pending = signal<Receipt | null>(null), pendingUnsent = signal(false), confirming = signal(false);
  const edits: Record<string, number> = {};
  let editRevision = 0;
  const cacheBusy = signal(false), cacheConfirming = signal(false);
  const immediateFlight = signal<{ operation: SettingsOperation; queued: Set<string> } | null>(null);
  const codeReadBusy = signal(false), codeSaveBusy = signal(false);
  const preferenceSaveBusy = signal(false), operationSaving = signal<SettingsOperation | null>(null);
  let savingOperation: { operation: SettingsOperation } | null = null;
  let pageAlive = true;
  const feedback = signal<ToastMessage | null>(null), saved = signal(false);
  let savedTimer: ReturnType<typeof setTimeout> | undefined;
  const pageActive = () => pageAlive && props.active !== false && lifecycle() === 'active';
  function clearSaved() { clearTimeout(savedTimer); saved.set(false); }
  function showSaved() {
    if (!pageActive()) return;
    clearSaved(); saved.set(true);
    savedTimer = setTimeout(() => saved.set(false), 1200);
  }
  function notifyError(title: string, retry?: () => void) {
    if (pageActive()) feedback.set({ kind: 'error', title, action: retry && { label: t('settings.voice.volcengine.retry'), onPress: retry } });
  }
  const saving = () => preferenceSaveBusy() || operationSaving()?.current() === true || cacheBusy();
  effect(() => { if (!pageActive()) untracked(() => { clearSaved(); feedback.set(null); }); });
  cleanup(clearSaved);
  const brandTransportID = app.connection()?.transportID ?? null;
  const brandPreference = signal<SidebarBrandPreference | null>(null), brandReadBusy = signal(false);
  let brandOwner: LocalPreferenceOwner<SidebarBrandPreference> | null = null;
  async function reloadBrandPreference() {
    const owner = brandOwner;
    if (!owner || brandReadBusy() || !state.current()) return;
    brandReadBusy.set(true);
    try { await owner.load(); }
    catch { if (brandOwner === owner && state.current()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void reloadBrandPreference(); }); }
    finally { if (brandOwner === owner) brandReadBusy.set(false); }
  }
  effect(() => {
    const operation = state.operation(), active = props.active !== false && lifecycle() === 'active', transportID = app.connection()?.transportID;
    untracked(() => {
      brandOwner?.dispose(); brandOwner = null; brandPreference.set(null); brandReadBusy.set(false);
      if (props.page !== 'appearance' || !active || !operation?.current() || !operation.scope || !brandTransportID || transportID !== brandTransportID) return;
      brandOwner = localCompatibilityPreferences.openSidebarBrand({ transportID: brandTransportID, expectedHost: operation.scope, current: () => pageAlive && operation.current(), currentHost: app.runtimeScope, currentTransportID: () => app.connection()?.transportID ?? null }, value => brandPreference.set(value));
      void reloadBrandPreference();
    });
  });
  cleanup(() => { brandOwner?.dispose(); brandOwner = null; });
  const iosPreference = signal<IosNativeUiPreference | null>(null), iosReadBusy = signal(false);
  let iosOwner: LocalPreferenceOwner<IosNativeUiPreference> | null = null;
  async function reloadIosPreference() {
    const owner = iosOwner;
    if (!owner || iosReadBusy() || !state.current()) return;
    iosReadBusy.set(true);
    try { await owner.load(); }
    catch { if (iosOwner === owner && state.current()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void reloadIosPreference(); }); }
    finally { if (iosOwner === owner) iosReadBusy.set(false); }
  }
  effect(() => {
    const operation = state.operation(), active = props.active !== false && lifecycle() === 'active';
    untracked(() => {
      iosOwner?.dispose(); iosOwner = null; iosPreference.set(null); iosReadBusy.set(false);
      if (props.page !== 'appearance' || !active || !operation?.current()) return;
      iosOwner = localCompatibilityPreferences.openIosNativeUi({ current: () => pageAlive && operation.current(), changed: value => iosPreference.set(value) });
      void reloadIosPreference();
    });
  });
  cleanup(() => { iosOwner?.dispose(); iosOwner = null; });
  const connection = app.connection();
  let journal = connection?.authorizationID ? openPreferenceReceipt(connection.id, connection.authorizationID) : null;
  const receiptReady = signal(!journal);
  cleanup(() => { pageAlive = false; void journal?.close().catch(() => {}); });
  async function restoreReceipt(retry = false) {
    // A retained navigation page can become active again after another settings
    // page owned this same partition. Reacquire explicitly, never through an old
    // asynchronous continuation or a mutable request proxy.
    if (journal && !journal.current() && connection?.authorizationID) {
      const previous = journal;
      journal = openPreferenceReceipt(connection.id, connection.authorizationID);
      receiptReady.set(false); void previous.close().catch(() => {});
    }
    if (!journal || receiptReady()) return;
    const captured = journal;
    try { if (retry) await captured.retry(); else await captured.ready; }
    catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
    if (!pageAlive || journal !== captured || !captured.current()) return;
    const saved = captured.value();
    pending.set(saved); pendingUnsent.set(false); editRevision = Math.max(editRevision, saved?.revision ?? 0);
    for (const key of Object.keys(changes())) edits[key] = ++editRevision;
    const restored = { ...changes() };
    for (const [key, value] of Object.entries(saved?.submitted ?? {})) {
      if (key in restored) continue;
      restored[key] = value; edits[key] = saved!.edits[key]!;
    }
    changes.set(restored);
    receiptReady.set(true);
  }

  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, state.current, () => state.operation()?.current ?? (() => false), androidNavigationHeaderTopInset);
  const customThemes = signal<Theme[]>([]), themeBusy = signal(false);
  const fields = settingsPreferenceFields.filter(field => field.page === props.page);
  const validationMessage = (field?: (typeof fields)[number]) => `${field ? t(field.title) : t('common.unavailable')}${field?.kind === 'number' ? `: ${field.min}–${field.max}` : ''}`;
  function reportOperationFailure(message: string, fallback: string, retry?: () => void) {
    const known = [t('settings.github.native.unknown'), t('settings.preferences.native.notApplied'), t('chat.chatInput.toast.reloadFailed'), t('settings.voice.volcengine.saveFailed'), ...fields.map(validationMessage)];
    notifyError(known.includes(message) ? message : fallback, retry);
  }
  async function perform(work: (operation: SettingsOperation) => Promise<void>, operation = state.operation(), save = false) {
    if (!operation?.current() || state.busy()) return;
    if (save) { clearSaved(); feedback.set(null); operationSaving.set(operation); }
    try {
      await state.perform(work, operation);
      if (!operation.current() || !state.error()) return;
      const retry = pending() || !receiptReady() ? () => { void retryRefresh(); } : !state.ready() ? () => { void load(); } : undefined;
      reportOperationFailure(state.error(), t(save && !pending()?.acknowledged ? 'settings.voice.volcengine.saveFailed' : 'chat.chatInput.toast.reloadFailed'), retry);
    } finally {
      if (save && operationSaving() === operation) operationSaving.set(null);
    }
  }
  const initial = (key: string) => key === 'sidebarBrandName' ? brandPreference()?.sidebarBrandName : key === 'iosNativeUiEnabled' ? iosPreference()?.iosNativeUiEnabled : isDeviceAppearancePreference(key) ? deviceAppearance()?.[key] : isDeviceChatPreference(key) ? deviceChatPreferences()?.[key] : settings()[key] ?? settingsPreferenceFields.find(field => field.key === key)?.initial;
  const value = (key: string) => key in changes() ? changes()[key] : initial(key);
  const disabled = () => state.busy() || preferenceSaveBusy() || confirming() || cacheBusy() || cacheConfirming() || !receiptReady() || !state.ready();
  const deviceDisabled = () => !state.current() || props.active === false || lifecycle() !== 'active' || confirming() || cacheBusy() || cacheConfirming() || preferenceSaveBusy() && savingOperation?.operation === state.operation();
  const fieldDisabled = (key: string) => {
    if (isIndependentDevicePreference(key)) return deviceDisabled();
    if (!immediateChatPreferences.has(key)) return disabled();
    const flight = immediateFlight();
    if (flight?.operation.current()) return false;
    return !state.current() || !!pending() || disabled();
  };
  const hasIndependentDraft = () => Object.keys(changes()).some(isIndependentDevicePreference);
  const cacheDisabled = () => state.busy() || preferenceSaveBusy() || confirming() || cacheBusy() || cacheConfirming();
  async function reloadDeviceCodeFontSize() {
    if (!pageAlive || props.active === false || !state.current() || codeReadBusy() || codeSaveBusy()) return;
    codeReadBusy.set(true);
    try { await loadDeviceAppearance(); }
    catch { if (state.current()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void reloadDeviceCodeFontSize(); }); }
    finally { if (pageAlive) codeReadBusy.set(false); }
  }
  async function requestCacheClear() {
    if (!pageActive() || cacheDisabled()) return;
    const clear = props.clearHistoryCache ?? clearHistoryCache;
    cacheConfirming.set(true);
    try {
      const answer = await showNativeConfirm({ title: t('settings.yuri.visual.transcriptCache.dialog.title'), description: t('settings.yuri.visual.transcriptCache.dialog.description'), actions: [
        { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
        { id: 'clear', label: t('settings.yuri.visual.transcriptCache.action'), role: 'destructive' },
      ] });
      if (!pageAlive || answer.action !== 'clear') return;
      clearSaved(); feedback.set(null); cacheBusy.set(true);
      // This is one device-local cache operation, independent of Host leases.
      // Its durable cleanup journal and retry belong to the singleton cache.
      await clear();
      showSaved();
    } catch { notifyError(t('settings.yuri.visual.transcriptCache.toast.failed'), () => { void requestCacheClear(); }); }
    finally { if (pageAlive) { cacheBusy.set(false); cacheConfirming.set(false); } }
  }
  function update(key: string, next: unknown) {
    if (fieldDisabled(key)) return;
    const immediate = immediateChatPreferences.has(key) ? state.operation() : null;
    if (immediate && next === value(key)) return;
    if (key === 'iosNativeUiEnabled') {
      if (!iosPreference() || iosReadBusy() || !state.current()) return;
    }
    if (key === 'sidebarBrandName') {
      if (!brandOwner?.snapshot() || brandReadBusy() || !state.current()) return;
    }
    if (isDeviceAppearancePreference(key)) {
      if (props.active === false || !state.current() || !deviceAppearance() || codeReadBusy()) return;
    }
    clearSaved();
    edits[key] = ++editRevision;
    const retained = { ...changes() };
    if (next === initial(key) && !(key in (pending()?.patch ?? {}))) delete retained[key]; else retained[key] = next;
    changes.set(retained);
    if (immediate) void submitImmediatePreference(immediate, key);
  }
  async function back(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current() || state.busy() || confirming() || cacheBusy() || cacheConfirming() || codeSaveBusy() || preferenceSaveBusy()) return;
    confirming.set(true);
    try {
      await restoreReceipt();
      let receipt = pending();
      if (receipt) {
        const captured = journal;
        if (!captured) throw new Error('preference-receipt-authorization-required');
        // Leaving is not discarding: transfer the original operation/revisions
        // durably before asking about unrelated unsent edits or popping.
        if (pendingUnsent()) {
          await clearUnsent(receipt, captured);
          receipt = pending();
        } else await captured.handoff(receipt);
        if (journal !== captured || !captured.current()) throw new Error('preference-receipt-retired');
      }
      if (!operation.current()) return;
      const unsent = Object.keys(changes()).some(key => !receipt || edits[key] !== receipt.edits[key]);
      if (!unsent) { props.onBack(); return; }
      const answer = await showNativeConfirm({ title: t('filesView.unsaved.title'), description: t('sessions.scheduledTasks.workspace.confirm.discardChanges'), actions: [
        { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
        { id: 'discard', label: t('filesView.unsaved.discard'), role: 'destructive' },
      ] });
      if (operation.current() && answer.action === 'discard') props.onBack();
    } catch {
      if (operation.current()) {
        state.error.set(t('settings.voice.volcengine.saveFailed'));
        notifyError(state.error(), () => { void back(); });
      }
    }
    finally { if (pageAlive) confirming.set(false); }
  }
  effect(() => {
    const blocked = state.busy() || confirming() || cacheBusy() || cacheConfirming() || codeSaveBusy() || preferenceSaveBusy() || !receiptReady() || !!pending() || Object.keys(changes()).length > 0;
    untracked(() => props.onCollectionNavigation?.({ blocked, back: () => { void back(); } }));
  });
  async function refreshCommitted(operation: SettingsOperation, snapshot?: Row, notify = true) {
    const receipt = pending(), captured = journal;
    if (receipt && pendingUnsent()) {
      if (!captured) throw new Error(t('settings.voice.volcengine.saveFailed'));
      await clearUnsent(receipt, captured); return;
    }
    const confirmed = snapshot ?? settingsObject(await operation.request('/api/config/settings'));
    if (!operation.current()) return;
    if (receipt?.acknowledged && !settingsPreferenceReadbackMatches(receipt.patch, confirmed)) throw new Error(t('settings.preferences.native.notApplied'));
    settings.set(confirmed); state.ready.set(true);
    await refreshNativeAppearance(receipt?.acknowledged ? () => operation.current() && pending() === receipt && journal === captured && captured?.current() === true : undefined);
    if (!operation.current()) return;
    // Appearance reports failures through its signal as well as rejected calls.
    if (nativeAppearance.error()) throw new Error(t('chat.chatInput.toast.reloadFailed'));
    if (receipt && !receipt.acknowledged) throw new Error(t('settings.github.native.unknown'));
    if (pending() !== receipt) return;
    if (receipt) {
      if (!captured?.current() || journal !== captured) throw new Error(t('settings.voice.volcengine.saveFailed'));
      if (captured.value()) {
        await captured.confirm(receipt);
        if (!operation.current() || journal !== captured || !captured.current()) return;
        await captured.clear(receipt);
        if (!operation.current() || journal !== captured || !captured.current()) return;
      }
    }
    if (receipt) clearSubmitted(receipt);
    pending.set(null);
    if (notify) { state.notice.set(t('filesView.editor.saved')); showSaved(); }
  }
  async function retryRefresh() {
    await perform(async operation => { await restoreReceipt(true); await refreshCommitted(operation); }, state.operation(), true);
  }
  async function retryAppearance() {
    await perform(async operation => {
      await refreshNativeAppearance();
      if (operation.current() && nativeAppearance.error()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void retryAppearance(); });
    });
  }
  async function clearUnsent(receipt: Receipt, captured: NonNullable<typeof journal>) {
    if (journal !== captured || !pendingUnsent()) throw new Error(t('settings.voice.volcengine.saveFailed'));
    try { await captured.cancelUnsent(receipt); }
    catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
    if (!pageAlive || journal !== captured || !captured.current() || pending() !== receipt) return;
    // Durable cleanup succeeded for this owner-proven unsent attempt. Keep all
    // submitted/newer edits; the next explicit Save may create a new operation.
    pending.set(null); pendingUnsent.set(false); state.error.set(''); state.notice.set('');
  }
  function clearSubmitted(receipt: Receipt) {
    const retained = { ...changes() };
    for (const key of Object.keys(receipt.submitted)) if (edits[key] === receipt.edits[key]) delete retained[key];
    changes.set(retained);
  }
  async function dispatchPreferences(operation: SettingsOperation, patch: Row, submitted: Row = {}): Promise<Row> {
    if (pending()) throw new Error(t('settings.github.native.unknown'));
    const captured = journal;
    if (!captured?.current()) throw new Error(t('common.unavailable'));
    const receipt: Receipt = { acknowledged: false, patch: { ...patch }, submitted: { ...submitted }, edits: Object.fromEntries(Object.keys(submitted).map(key => [key, edits[key]])), revision: editRevision };
    // Register before dispatch; a lease change may hide even a successful ACK.
    pending.set(receipt); pendingUnsent.set(true);
    try { await captured.prepare(receipt); }
    catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
    if (!operation.current() || !pageAlive || journal !== captured || !captured.current()) return {};
    captured.enterPut(receipt); pendingUnsent.set(false);
    let response: Row;
    try { response = await operation.transaction('/api/config/settings', 'PUT', patch); }
    // The route has no durable operation receipt or atomic reject contract.
    // Even an error may follow a committed persist, so retain the unknown.
    catch { throw new Error(t('settings.github.native.unknown')); }
    if (!operation.current() || pending() !== receipt || journal !== captured || !captured.current()) return response;
    receipt.acknowledged = true;
    pending.set({ ...receipt });
    await captured.confirm(receipt);
    return response;
  }
  async function writePreferences(operation: SettingsOperation, patch: Row, submitted: Row = {}, notify = true) {
    if (pending()) { await refreshCommitted(operation, undefined, notify); return; }
    await dispatchPreferences(operation, patch, submitted);
    if (!operation.current()) return;
    await refreshCommitted(operation, undefined, notify);
  }
  async function submitImmediatePreference(operation: SettingsOperation, key: string) {
    if (!operation.current()) return;
    const existing = immediateFlight();
    if (existing?.operation === operation) {
      existing.queued.add(key);
      return;
    }
    const flight = { operation, queued: new Set([key]) };
    immediateFlight.set(flight);
    await perform(async () => {
      let wrote = false;
      try {
        // Each activation queues only its own field. A newer value can replace
        // an unsent edit, but only a confirmed receipt admits the next PUT.
        for (const field of flight.queued) {
          if (!operation.current() || pending()) break;
          flight.queued.delete(field);
          if (!(field in changes())) continue;
          const next = changes()[field];
          if (next === initial(field)) {
            const retained = { ...changes() };
            delete retained[field];
            changes.set(retained);
            continue;
          }
          await writePreferences(operation, settingsPreferencePatch({ [field]: next }), { [field]: next }, false);
          wrote = true;
        }
        if (wrote && operation.current() && !pending()) { state.notice.set(t('filesView.editor.saved')); showSaved(); }
      } finally {
        // Failed or retired flights leave unsent edits in the normal draft.
        if (immediateFlight() === flight) immediateFlight.set(null);
      }
    }, operation, true);
  }
  async function loadThemes(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (themeBusy() || !operation.current()) return;
    themeBusy.set(true);
    try {
      const result = settingsObject(await operation.request('/api/config/themes'));
      const rows: unknown[] = settingsRows(result.themes);
      const valid = rows.filter(isValidTheme);
      if (valid.length !== rows.length) throw new Error('Invalid theme catalog');
      if (operation.current()) customThemes.set(valid);
    } catch { if (operation.current()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void loadThemes(); }); }
    finally { if (operation.current()) themeBusy.set(false); }
  }
  function refreshFromPull() {
    const recover = !!pending() || !receiptReady() && state.ready();
    if (recover) void retryRefresh();
    else if (!state.ready()) void load();
    if (props.page !== 'appearance') return;
    if (state.ready() && !recover) {
      void loadThemes();
      if (nativeAppearance.error()) void retryAppearance();
    }
    if (deviceAppearanceError()) void reloadDeviceCodeFontSize();
    if (!brandPreference()) void reloadBrandPreference();
    if (!iosPreference()) void reloadIosPreference();
  }
  async function load(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    // Delegate cold reads to the existing singleton. The appearance root still
    // owns projection into native consumers; no second device store is created.
    if (props.page === 'appearance' && !deviceAppearance() && !deviceAppearanceError()) void reloadDeviceCodeFontSize();
    await perform(async (operation) => {
      if (props.page === 'chat') await deviceChatPreferenceStore.load();
      const result = settingsObject(await operation.request('/api/config/settings'));
      if (!operation.current()) return;
      settings.set(result); state.ready.set(true);
      await restoreReceipt();
      if (pending()) await refreshCommitted(operation, result);
    }, operation);
    if (props.page === 'appearance' && state.ready()) await loadThemes(operation);
  }
  effect(() => { const operation = state.operation(), active = props.active !== false && lifecycle() === 'active'; untracked(() => { if (active && operation?.current()) void load(operation); }); });
  state.observeOperation(() => { immediateFlight.set(null); themeBusy.set(false); confirming.set(false); clearSaved(); feedback.set(null); });
  effect(() => {
    if (deviceAppearanceError() !== 'device-appearance-read-failed') return;
    untracked(() => {
      if (props.page === 'appearance' && state.current() && !codeReadBusy()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void reloadDeviceCodeFontSize(); });
    });
  });
  effect(() => {
    if (!nativeAppearance.error()) return;
    untracked(() => {
      if (props.page === 'appearance' && state.current() && !state.busy()) notifyError(t('chat.chatInput.toast.reloadFailed'), () => { void retryAppearance(); });
    });
  });
  async function save(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current() || preferenceSaveBusy() || codeSaveBusy()) return;
    const hostAdmitted = !disabled();
    if (!hostAdmitted && (deviceDisabled() || !hasIndependentDraft())) return;
    const capturedSave = { operation };
    savingOperation = capturedSave; preferenceSaveBusy.set(true); clearSaved(); feedback.set(null);
    const work = async (operation: SettingsOperation) => {
      if (!operation.current()) return;
      let patch: Row;
      const deviceValues: Partial<DeviceAppearance> = {};
      const snapshot = Object.fromEntries(Object.entries(changes()).filter(([key]) => hostAdmitted || isIndependentDevicePreference(key))), submittedEdits = { ...edits };
      const local = Object.fromEntries(Object.entries(snapshot).filter(([key]) => isDeviceChatPreference(key))) as Partial<DeviceChatPreferences>;
      try {
        if ('codeFontSize' in snapshot) {
          const raw = snapshot.codeFontSize;
          if (!deviceAppearance() || typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) throw new Error('codeFontSize');
          const codeSize = Number(raw);
          if (!Number.isInteger(codeSize) || codeSize < 50 || codeSize > 200) throw new Error('codeFontSize');
          deviceValues.codeFontSize = codeSize;
        }
        if ('editorFontSize' in snapshot) {
          const raw = snapshot.editorFontSize;
          if (!deviceAppearance() || typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim()) || !Number.isFinite(Number(raw))) throw new Error('editorFontSize');
          deviceValues.editorFontSize = deviceEditorFontSize(Number(raw));
        }
        if ('fileEditorKeymap' in snapshot) {
          if (!deviceAppearance() || snapshot.fileEditorKeymap !== 'default' && snapshot.fileEditorKeymap !== 'vim') throw new Error('fileEditorKeymap');
          deviceValues.fileEditorKeymap = deviceFileEditorKeymap(snapshot.fileEditorKeymap);
        }
        // A pending Host operation admits only its recovery lane. Device-local
        // edits remain independently saveable, never part of its receipt/PUT.
        if ('iosNativeUiEnabled' in snapshot && (!iosOwner?.snapshot() || typeof snapshot.iosNativeUiEnabled !== 'boolean')) throw new Error('iosNativeUiEnabled');
        if ('sidebarBrandName' in snapshot && (!brandOwner?.snapshot() || typeof snapshot.sidebarBrandName !== 'string')) throw new Error('sidebarBrandName');
        patch = !hostAdmitted || pending() ? {} : settingsPreferencePatch(Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== 'sidebarBrandName' && key !== 'iosNativeUiEnabled' && !isDeviceChatPreference(key) && !isDeviceAppearancePreference(key))));
      }
      catch (failure) {
        const field = fields.find(item => item.key === (failure instanceof Error ? failure.message : ''));
        throw new Error(validationMessage(field));
      }
      for (const key of ['codeFontSize', 'editorFontSize', 'fileEditorKeymap'] as const) {
        if (deviceValues[key] === undefined) continue;
        codeSaveBusy.set(true);
        try {
          if (key === 'fileEditorKeymap') await saveDeviceFileEditorKeymap(deviceValues[key]!);
          else await (key === 'codeFontSize' ? saveDeviceCodeFontSize : saveDeviceEditorFontSize)(deviceValues[key]!);
        }
        catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
        finally { if (pageAlive) codeSaveBusy.set(false); }
        if (!pageAlive) return;
        const retained = { ...changes() };
        if (edits[key] === submittedEdits[key]) delete retained[key];
        changes.set(retained);
        // Device success survives a lease change; the old captured Host lane
        // must never dispatch its mixed Host patch on the renewed connection.
        if (!operation.current()) return;
      }
      if (Object.keys(local).length) {
        await deviceChatPreferenceStore.save(local);
        if (!operation.current()) return;
        const retained = { ...changes() };
        for (const key of Object.keys(local)) if (edits[key] === submittedEdits[key]) delete retained[key];
        changes.set(retained);
      }
      if ('iosNativeUiEnabled' in snapshot) {
        const owner = iosOwner;
        if (!owner || typeof snapshot.iosNativeUiEnabled !== 'boolean') throw new Error(t('settings.voice.volcengine.saveFailed'));
        try { await owner.save({ iosNativeUiEnabled: snapshot.iosNativeUiEnabled }); }
        catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
        if (!operation.current() || iosOwner !== owner) return;
        const retained = { ...changes() };
        if (edits.iosNativeUiEnabled === submittedEdits.iosNativeUiEnabled) delete retained.iosNativeUiEnabled;
        changes.set(retained);
      }
      if ('sidebarBrandName' in snapshot) {
        const owner = brandOwner;
        if (!owner || typeof snapshot.sidebarBrandName !== 'string') throw new Error(t('settings.voice.volcengine.saveFailed'));
        try { await owner.save({ sidebarBrandName: snapshot.sidebarBrandName }); }
        catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
        if (!operation.current() || brandOwner !== owner || app.connection()?.transportID !== brandTransportID) return;
        const retained = { ...changes() };
        if (edits.sidebarBrandName === submittedEdits.sidebarBrandName) delete retained.sidebarBrandName;
        changes.set(retained);
      }
      if (!hostAdmitted) { showSaved(); return; }
      if (savingOperation === capturedSave) { preferenceSaveBusy.set(false); savingOperation = null; }
      if (pending()) { await refreshCommitted(operation); return; }
      if (!Object.keys(patch).length) {
        if (!Object.keys(changes()).length) { state.notice.set(t('filesView.editor.saved')); showSaved(); }
        return;
      }
      await writePreferences(operation, patch, Object.fromEntries(Object.keys(patch).map(key => [key, snapshot[key]])));
    };
    try {
      if (hostAdmitted) await perform(work, operation, true);
      else await work(operation);
    } catch (failure) {
      if (operation.current()) reportOperationFailure(failure instanceof Error ? failure.message : '', t('settings.voice.volcengine.saveFailed'));
    } finally {
      if (savingOperation === capturedSave) {
        if (pageAlive) preferenceSaveBusy.set(false);
        savingOperation = null;
      }
    }
  }
  const themeItems = (variant: 'light' | 'dark') => [...new Map([...themes, ...customThemes()].map(theme => [theme.metadata.id, theme])).values()]
    .filter(theme => theme.metadata.variant === variant)
    .sort((a, b) => a.metadata.name.localeCompare(b.metadata.name))
    .map(({ metadata }) => {
      const suffix = variant === 'light' ? ' Light' : ' Dark';
      return { value: metadata.id, title: metadata.name.endsWith(suffix) ? metadata.name.slice(0, -suffix.length) : metadata.name };
    });
  const themeValue = (variant: 'light' | 'dark') => nativeAppearance.current()?.themeIDs[variant] || text(settings()[variant === 'light' ? 'lightThemeId' : 'darkThemeId']);
  async function selectTheme(variant: 'light' | 'dark', id: string, operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current() || disabled()) return;
    await perform(async (operation) => {
      if (pending()) { await refreshCommitted(operation); return; }
      if (!themeItems(variant).some(item => item.value === id)) return;
      const current = settingsObject(await operation.request('/api/config/settings'));
      if (!operation.current()) return;
      const patch = { [variant === 'light' ? 'lightThemeId' : 'darkThemeId']: id, ...(nativeAppearanceModeFromSettings(current) === variant ? { themeId: id, themeVariant: variant } : {}) };
      await writePreferences(operation, patch);
    }, operation, true);
  }
  async function selectThemeMode(next: string) {
    if (disabled()) return;
    await perform(async operation => {
      if (next !== 'system' && next !== 'light' && next !== 'dark') return;
      if (pending()) { await refreshCommitted(operation); return; }
      try {
        await saveNativeAppearanceMode(next, operation.current, (path, method, body) => {
          if (path === '/api/config/settings' && method?.toUpperCase() === 'PUT') return dispatchPreferences(operation, settingsObject(body));
          return operation.request(path, method, body);
        });
      } catch (failure) {
        if (pending() && !pendingUnsent() && !pending()!.acknowledged) throw new Error(t('settings.github.native.unknown'));
        throw failure;
      }
      if (operation.current() && pending()) await refreshCommitted(operation);
      if (operation.current()) props.onAppearanceChange?.(next);
    }, state.operation(), true);
  }
  const groups: readonly PreferenceGroup[] = props.page === 'appearance' ? appearanceGroups : chatGroups;
  const visibleRows = (group: PreferenceGroup) => group.rows.map(row => `${props.page}.${row}`).filter(id => {
    if (group.searchOnly && props.target !== id) return false;
    if (id === 'chat.collapsible-thinking' && value('showReasoningTraces') !== true && props.target !== id) return false;
    const field = fields.find(field => field.id === id);
    return state.ready() || !!field && isIndependentDevicePreference(field.key);
  });
  const fieldUnavailable = (key: string) => fieldDisabled(key)
    || isDeviceAppearancePreference(key) && (!deviceAppearance() || codeReadBusy())
    || key === 'sidebarBrandName' && (!brandOwner?.snapshot() || brandReadBusy())
    || key === 'iosNativeUiEnabled' && (!iosPreference() || iosReadBusy());
  const fieldDescription = (field: (typeof fields)[number]) => field.description ? t(field.description) : undefined;
  const outsideDescription = (group: PreferenceGroup) => group.key === 'pwa-orientation' || group.key === 'browser-keyboard';
  const groupDescription = (group: PreferenceGroup) => {
    if (!outsideDescription(group)) return undefined;
    const field = fields.find(field => field.id === `appearance.${group.rows[0]}`);
    return field && fieldDescription(field);
  };
  const previewVisible = signal(false);
  const previewVisibility = createPreferencePreviewVisibility(visible => previewVisible.set(visible));
  const recovering = () => !!pending() && !hasIndependentDraft();
  return <View class="flex-1"><Scroll ref={scroll} onLayout={previewVisibility.onViewportLayout} onScroll={event => { navigation.onScroll(event); previewVisibility.onScroll(event); }} class="flex-1" contentStyle={settingsPageContent()}
    onScrollDragEnd={settingsPullToRefresh(refreshFromPull)}>
    <SettingsPageActions register={props.registerHeader}><SettingsConfirmButton inNavigationBar={!!props.registerHeader} testID="settings-preferences-save"
      label={t(recovering() ? 'settings.voice.volcengine.retry' : 'settings.plugins.page.action.save')} icon={recovering() ? 'refresh' : 'check'}
      status={saving() ? 'saving' : saved() ? 'saved' : undefined}
      disabled={recovering() ? !state.current() || disabled() : !Object.keys(changes()).length || disabled() && (deviceDisabled() || !hasIndependentDraft())}
      onPress={() => { if (recovering()) void retryRefresh(); else void save(); }} /></SettingsPageActions>
    {/* The preview anchor measures its position in Scroll content coordinates. */}
    <Each of={state.ready() ? fields.filter(field => field.id === 'chat.render-mode') : []}>{field =>
      <SettingsTarget id={field().id} target={props.target} onReveal={node => { void navigation.reveal(node); }} onLayout={previewVisibility.onFieldLayout}>
        <SettingsGroup testID="settings-preferences-group-render" label={t(field().title)}>
          <SettingsPreferenceChoiceField field={field()} value={value(field().key)} previewVisible={previewVisible()}
            active={props.active !== false && state.current()} disabled={fieldUnavailable(field().key) || !state.current()}
            onChange={next => { if (state.current() && !fieldUnavailable(field().key)) update(field().key, next); }} />
        </SettingsGroup>
      </SettingsTarget>}
    </Each>
    <Each of={groups} key={group => group.key}>{group => <If when={visibleRows(group()).length > 0}>
      <SettingsGroup testID={`settings-preferences-group-${group().key}`} label={group().label ? t(group().label!) : undefined} description={groupDescription(group())}
        actions={group().key === 'theme' ? <>
          <Button accessibilityLabel={t('settings.yuri.visual.field.themeImportInfoAria')} class="size-9 items-center justify-center rounded-full active:bg-accent"
            onPress={() => { void showNativeConfirm({
              title: t('settings.yuri.visual.field.themeImportInfoAria'),
              description: t('settings.yuri.visual.field.themeImportInfoTooltip'),
              actions: [{ id: 'close', label: t('dialog.common.actions.close'), role: 'cancel' }],
            }); }}><Icon name="information" size={14} /></Button>
        </> : undefined}>
        <Each of={visibleRows(group())} key={id => id}>{(id, index) => <SettingsTarget id={id()} target={props.target} onReveal={node => { void navigation.reveal(node); }}>
          <If when={id() === 'appearance.theme-mode'}><SettingsRow label={t('settings.yuri.visual.field.themeMode')}>
            <SettingsPreferenceSegments label={t('settings.yuri.visual.field.themeMode')}
              value={nativeAppearance.current()?.mode ?? nativeAppearanceModeFromSettings(settings())}
              disabled={disabled() || nativeAppearance.saving()} items={themeModeItems()} testID="settings-theme-mode" onChange={next => { void selectThemeMode(next); }} />
          </SettingsRow></If>
          <If when={id() === 'appearance.language'}><SettingsRow label={t('settings.appearance.language.label')} description={t('settings.appearance.language.description')}>
            <SettingsSelect label={t('settings.appearance.language.select')} value={language()}
              items={Object.entries(languageLabelKeys).map(([value, key]) => ({ value, title: t(key) }))}
               disabled={disabled()} onChange={next => {
                 if (disabled() || next === language()) return;
                 void perform(async operation => {
                   await Storage.setItem('language', next);
                   if (operation.current()) { language.set(next); showSaved(); }
                 }, state.operation(), true);
               }} />
          </SettingsRow></If>
          <Each of={(['light', 'dark'] as const).filter(variant => id() === `appearance.${variant}-theme`)}>{variant => <SettingsRow separated
             label={t(variant() === 'light' ? 'settings.yuri.visual.field.lightTheme' : 'settings.yuri.visual.field.darkTheme')}>
            <SettingsSelect testID={`settings-theme-${variant()}`} searchable label={t(variant() === 'light' ? 'settings.yuri.visual.field.selectLightThemeAria' : 'settings.yuri.visual.field.selectDarkThemeAria')}
              value={themeValue(variant())} items={themeItems(variant())} disabled={disabled() || themeBusy() || nativeAppearance.saving()} onChange={next => { void selectTheme(variant(), next); }} />
          </SettingsRow>}</Each>
          <Each of={fields.filter(field => field.id === id())}>{field => <>
            <If when={field().consumer === 'device-cache'}><SettingsRow separated={index() > 0} label={t(field().title)}
               description={t('settings.yuri.visual.transcriptCache.description')}>
               <Button testID="settings-transcript-cache-clear" class={settingsAction} disabled={cacheDisabled()} onPress={() => { void requestCacheClear(); }}><Text class="text-sm font-medium text-foreground">{t('settings.yuri.visual.transcriptCache.action')}</Text></Button>
            </SettingsRow></If>
            <If when={field().consumer !== 'device-cache' && !hasPreferenceChoicePresentation(field().key)}>
              <If when={field().kind === 'boolean' && (field().key !== 'iosNativeUiEnabled' || !!iosPreference())} else={
                <SettingsRow label={t(field().title)} description={outsideDescription(group()) ? undefined : fieldDescription(field())} separated={index() > 0}>
                  <If when={!!field().options || field().key === 'monoFont'}>
                    <SettingsSelect label={t(field().title)} value={text(value(field().key)) || (field().key === 'monoFont' ? DEFAULT_MONO_FONT : '')}
                      items={field().key === 'monoFont' ? CODE_FONT_OPTIONS.map(option => ({ value: option.id, title: option.label })) : (field().options ?? []).map(option => ({ value: option.value, title: t(option.title) }))}
                      disabled={fieldUnavailable(field().key)} onChange={next => update(field().key, next)} />
                  </If>
                   <If when={field().kind !== 'boolean' && !field().options && field().key !== 'monoFont' && (field().key !== 'sidebarBrandName' || !!brandPreference())}>
                    <SettingsTextInput testID={`settings-basics-${field().key}`} accessibilityLabel={t(field().title)}
                      accessibilityDescription={field().kind === 'number' ? `${field().min}–${field().max}` : undefined}
                      keyboardType={field().kind === 'number' ? 'decimal-pad' : undefined}
                      autoCapitalize="none" autoCorrect={false} value={value(field().key) === undefined ? '' : String(value(field().key))}
                       placeholder={isDeviceFontSize(field().key) && !deviceAppearance() && !codeReadBusy() ? '—' : undefined}
                       disabled={fieldUnavailable(field().key)} onChange={next => update(field().key, next)} />
                   </If>
                   <If when={field().key === 'sidebarBrandName' && !brandPreference() && !brandReadBusy() || field().key === 'iosNativeUiEnabled' && !iosPreference() && !iosReadBusy()}>
                     <SettingsValue>—</SettingsValue>
                   </If>
                  <If when={field().kind !== 'boolean' && !!resetLabels[field().key]}>
                    <Button testID={`settings-reset-${field().key}`} accessibilityLabel={t(resetLabels[field().key] ?? 'settings.common.actions.reset')}
                      class="size-9 items-center justify-center rounded-full active:bg-accent disabled:opacity-40" disabled={fieldUnavailable(field().key)}
                      onPress={() => update(field().key, field().key === 'monoFont' ? DEFAULT_MONO_FONT : field().initial)}>
                      <Icon name="restart" size={14} />
                    </Button>
                  </If>
                </SettingsRow>
              }>
                <SettingsToggleRow testID={`settings-preference-${field().key}`} label={t(field().title)} description={fieldDescription(field())} separated={index() > 0}
                  checked={value(field().key) === true} disabled={fieldUnavailable(field().key)} onChange={next => update(field().key, next)} />
              </If>
            </If>
            <If when={hasPreferenceChoicePresentation(field().key)}>
              <SettingsPreferenceChoiceField field={field()} value={value(field().key)} separated={index() > 0}
                disabled={fieldUnavailable(field().key) || props.active === false || !state.current()}
                onChange={next => { if (props.active !== false && state.current() && !fieldUnavailable(field().key)) update(field().key, next); }} />
            </If>
          </>}</Each>
        </SettingsTarget>}</Each>
      </SettingsGroup>
    </If>}</Each>
  </Scroll><If when={state.busy() && !state.ready() && !saving()}><SettingsSheetLoading active={pageActive()} /></If>
    <NativeToast testID="settings-preferences-feedback" message={feedback()} active={pageActive()} topInset={androidNavigationHeaderTopInset()} />
  </View>;
}
