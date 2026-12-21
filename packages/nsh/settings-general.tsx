import { cleanup, computed, effect, lifecycle, platform, Scroll, signal, Storage, Text, untracked, View, type ScrollRef } from 'nsh';
import { Button } from 'nsh/base';
import { CODE_FONT_OPTIONS, DEFAULT_MONO_FONT } from '../ui/src/lib/fontOptions';
import { themes } from '../ui/src/lib/theme/themes';
import { guiPluginThemesForHost } from './chrome-decorations-catalog';
import { isValidTheme } from '../ui/src/contexts/theme-validation';
import type { Theme } from '../ui/src/types/theme';
import { nativeAppearance, refreshNativeAppearance, saveNativeAppearanceMode } from './appearance';
import { nativeAppearanceModeFromSettings } from './appearance-core';
import {
  chatAmbientBackdropEnabled,
  loadChatAmbientBackdropPreference,
  setChatAmbientBackdropEnabled,
} from './chat-ambient-backdrop-preference';
import { deviceAppearance, loadDeviceAppearance, saveDeviceCodeFontSize, saveDeviceEditorFontSize } from './device-appearance';
import { NativeToast, type ToastMessage } from './error-notice';
import { Icon } from './Icon';
import { ensureLocaleLoaded, language, t } from './i18n';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { localCompatibilityPreferences } from './local-compatibility-preferences';
import type { LocalPreferenceOwner, SidebarBrandPreference } from './local-compatibility-preferences-core';
import { text, type Row } from './model';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import {
  createStore,
  SettingsConfirmButton,
  SettingsGroup,
  SettingsHeaderIconButton,
  SettingsPageActions,
  SettingsRow,
  SettingsSelect,
  SettingsSheetLoading,
  SettingsTextInput,
  SettingsToggleRow,
  SettingsValue,
  settingsPageContent,
  settingsPageLifetime,
  settingsPullToRefresh,
  type SettingsOperation,
} from './settings-controls';
import { deviceChatPreferences, deviceChatPreferenceStore } from './settings-preferences-device';
import { SettingsPreferenceSegments } from './settings-preferences-fields';
import { settingsObject, settingsRows } from './settings-protocol';
import { createSettingsTargetNavigation } from './settings-search-core';
import { SettingsTarget } from './settings-target';
import { app } from './state';

const LANGUAGE_LABELS = {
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

type TypographyDraft = {
  fontSize: string;
  codeFontSize: string;
  editorFontSize: string;
  padding: string;
};

const TYPOGRAPHY_DEFAULTS = {
  fontSize: 100,
  codeFontSize: 100,
  editorFontSize: 13,
  padding: 100,
} as const;

const DEFAULT_SIDEBAR_BRAND_NAME = 'Yuri';

function numberOrDefault(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
}

function parseBoundedInt(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return null;
  const rounded = Math.round(num);
  if (rounded < min || rounded > max) return null;
  return rounded;
}

/**
 * Streamlined General settings page:
 * 1) Appearance (theme mode & language)
 * 2) Typography & Layout (code font, interface/code/editor font sizes, spacing density)
 * 3) Chat interaction (follow-up, reasoning traces, subagent prompting, question auto-delegate)
 * Notifications and Voice each live on their own dedicated top-level pages.
 */
export function SettingsGeneral(props: SettingsCallbacks & SettingsRoute & { active?: boolean }) {
  const desktop = nativeAppearance.desktop?.();
  const confirmedSettings = (row: Row) => desktop ? desktop.merge(row) : row;
  const isDesktop = () => platform?.desktop === true;
  const pageCurrent = () => props.active !== false && lifecycle() === 'active';
  const state = settingsPageLifetime(pageCurrent);
  const [s, setS] = createStore({
    settings: {} as Row,
    customThemes: [] as Theme[],
    themeBusy: false,
    saving: false,
    toast: null as ToastMessage | null,
    typo: {
      fontSize: String(TYPOGRAPHY_DEFAULTS.fontSize),
      codeFontSize: String(TYPOGRAPHY_DEFAULTS.codeFontSize),
      editorFontSize: String(TYPOGRAPHY_DEFAULTS.editorFontSize),
      padding: String(TYPOGRAPHY_DEFAULTS.padding),
    } as TypographyDraft,
  });
  let scroll!: ScrollRef;
  let pageAlive = true;
  const navigation = createSettingsTargetNavigation(
    () => scroll,
    state.current,
    () => state.operation()?.current ?? (() => false),
    androidNavigationHeaderTopInset,
  );

  const showSaved = () => setS('toast', { kind: 'success', title: t('filesView.editor.saved') });
  const showError = (title: string) => setS('toast', { kind: 'error', title });

  const brandValue = signal<SidebarBrandPreference | null>(null);
  const brandReadBusy = signal(false);
  const brandDraft = signal<string | null>(null);
  let brandOwner: LocalPreferenceOwner<SidebarBrandPreference> | null = null;
  let brandTransportID: string | null = null;
  let brandDraftRevision = 0;

  async function reloadBrand() {
    const current = brandOwner;
    if (!current || brandReadBusy() || !state.current()) return;
    brandReadBusy.set(true);
    try {
      await current.load();
    } catch {
      if (brandOwner === current && state.current()) {
        showError(t('chat.chatInput.toast.reloadFailed'));
      }
    } finally {
      if (brandOwner === current) brandReadBusy.set(false);
    }
  }

  effect(() => {
    const op = state.operation();
    const active = pageCurrent();
    const transportID = app.connection()?.transportID ?? null;
    untracked(() => {
      brandOwner?.dispose();
      brandOwner = null;
      brandTransportID = null;
      brandValue.set(null);
      brandDraft.set(null);
      brandReadBusy.set(false);
      if (!isDesktop() || !active || !op?.current() || !op.scope || !transportID) return;
      brandTransportID = transportID;
      brandOwner = localCompatibilityPreferences.openSidebarBrand(
        {
          transportID,
          windowId: desktop?.windowId,
          expectedHost: op.scope,
          current: () => pageAlive && op.current(),
          currentHost: desktop?.currentHost ?? app.runtimeScope,
          currentTransportID: desktop?.currentTransportID ?? (() => app.connection()?.transportID ?? null),
        },
        next => {
          brandValue.set(next);
        },
      );
      void reloadBrand();
    });
  });

  cleanup(() => {
    pageAlive = false;
    brandOwner?.dispose();
    brandOwner = null;
  });

  const initialTypography = (settings: Row = s.settings()): TypographyDraft => {
    const dev = deviceAppearance();
    return {
      fontSize: String(numberOrDefault(settings.fontSize, TYPOGRAPHY_DEFAULTS.fontSize)),
      codeFontSize: String(numberOrDefault(desktop?.preferences().codeFontSize ?? dev?.codeFontSize, TYPOGRAPHY_DEFAULTS.codeFontSize)),
      editorFontSize: String(numberOrDefault(desktop?.preferences().editorFontSize ?? dev?.editorFontSize, TYPOGRAPHY_DEFAULTS.editorFontSize)),
      padding: String(numberOrDefault(settings.padding, TYPOGRAPHY_DEFAULTS.padding)),
    };
  };

  async function loadThemes(op: SettingsOperation | null = state.operation()) {
    if (!op?.current() || s.themeBusy()) return;
    setS('themeBusy', true);
    try {
      const rows: unknown[] = settingsRows(settingsObject(await op.request('/api/config/themes')).themes);
      const valid = rows.filter(isValidTheme);
      if (op.current()) setS('customThemes', valid);
    } catch {
      // Custom theme catalog is optional; built-in themes remain selectable.
    } finally {
      setS('themeBusy', false);
    }
  }

  async function load(op: SettingsOperation | null = state.operation()) {
    if (!op?.current()) return;
    await state.perform(async lane => {
      const [confirmed] = await Promise.all([
        lane.request('/api/config/settings').then(settingsObject),
        deviceChatPreferenceStore.load().catch(() => undefined),
        loadDeviceAppearance().catch(() => undefined),
        loadChatAmbientBackdropPreference().catch(() => undefined),
        desktop?.ready(),
      ]);
      if (!lane.current()) return;
      setS({
        settings: confirmedSettings(confirmed),
        typo: initialTypography(confirmedSettings(confirmed)),
      });
      state.ready.set(true);
    }, op);
    if (state.ready()) void loadThemes(op);
  }

  effect(() => {
    const op = state.operation();
    const active = pageCurrent();
    untracked(() => {
      if (active && op?.current() && !state.ready() && !state.busy()) {
        void load(op);
      }
    });
  });
  state.observeOperation(op => {
    state.ready.set(false);
    if (op && pageCurrent()) void load(op);
  });

  async function patchConfig(patch: Row, refreshAppearance = false) {
    const op = state.operation();
    if (!op?.current() || s.saving()) return;
    setS({ saving: true, toast: null });
    try {
      if (desktop && Object.keys(patch).some(desktop.owns)) {
        await desktop.save(patch, op.current);
        if (op.current()) { setS('settings', desktop.merge(s.settings())); showSaved(); }
        return;
      }
      await op.transaction('/api/config/settings', 'PUT', patch);
      if (!op.current()) return;
      const confirmed = settingsObject(await op.request('/api/config/settings'));
      if (!op.current()) return;
      setS('settings', confirmedSettings(confirmed));
      if (refreshAppearance) await (desktop ? desktop.refresh() : refreshNativeAppearance());
      if (op.current()) showSaved();
    } catch {
      if (op.current()) showError(t('filesView.toast.saveFailed'));
    } finally {
      setS('saving', false);
    }
  }

  const buildThemeItems = (variant: 'light' | 'dark') =>
    [...new Map([
      ...themes,
      ...s.customThemes(),
      ...guiPluginThemesForHost(nativeAppearance.current()?.sourceHost?.hostID),
    ].map(theme => [theme.metadata.id, theme])).values()]
      .filter(theme => theme.metadata.variant === variant)
      .sort((a, b) => a.metadata.name.localeCompare(b.metadata.name))
      .map(({ metadata }) => {
        const suffix = variant === 'light' ? ' Light' : ' Dark';
        return {
          value: metadata.id,
          title: metadata.name.endsWith(suffix) ? metadata.name.slice(0, -suffix.length) : metadata.name,
        };
      });
  const lightThemeItems = computed(() => buildThemeItems('light'));
  const darkThemeItems = computed(() => buildThemeItems('dark'));
  const themeItems = (variant: 'light' | 'dark') => (variant === 'light' ? lightThemeItems() : darkThemeItems());

  const themeValue = (variant: 'light' | 'dark') =>
    nativeAppearance.current()?.themeIDs[variant] || text(s.settings()[variant === 'light' ? 'lightThemeId' : 'darkThemeId']);

  async function selectTheme(variant: 'light' | 'dark', id: string) {
    if (!themeItems(variant).some(i => i.value === id)) return;
    const mode = themeMode();
    await patchConfig(
      {
        [variant === 'light' ? 'lightThemeId' : 'darkThemeId']: id,
        ...(mode === variant ? { themeId: id, themeVariant: variant } : {}),
      },
      true,
    );
  }

  async function changeThemeMode(next: 'system' | 'light' | 'dark') {
    const op = state.operation();
    if (!op?.current() || s.saving()) return;
    setS({ saving: true, toast: null });
    try {
      if (desktop) {
        await desktop.saveMode(next, op.current);
        if (op.current()) { setS('settings', desktop.merge(s.settings())); showSaved(); }
        return;
      }
      await saveNativeAppearanceMode(next, op.current, (p, m, b) =>
        m?.toUpperCase() === 'PUT' ? op.transaction(p, m, b) : op.request(p, m, b),
      );
      if (!op.current()) return;
      const confirmed = settingsObject(await op.request('/api/config/settings'));
      if (op.current()) {
        setS('settings', confirmed);
        props.onAppearanceChange?.(next);
        showSaved();
      }
    } catch {
      if (op.current()) showError(t('filesView.toast.saveFailed'));
    } finally {
      setS('saving', false);
    }
  }

  async function changeLanguage(next: string) {
    if (s.saving() || next === language()) return;
    const op = state.operation();
    if (desktop && !op?.current()) return;
    setS({ saving: true, toast: null });
    try {
      await ensureLocaleLoaded(next);
      if (desktop && op) await desktop.save({ language: next }, op.current);
      else {
        await Storage.setItem('language', next);
        language.set(next);
      }
      showSaved();
    } catch {
      showError(t('filesView.toast.saveFailed'));
    } finally {
      setS('saving', false);
    }
  }

  async function saveAllowSubagentPrompt(next: boolean) {
    if (s.saving()) return;
    setS({ saving: true, toast: null });
    try {
      await deviceChatPreferenceStore.save({ allowPromptingSubagentSessions: next });
      showSaved();
    } catch {
      showError(t('filesView.toast.saveFailed'));
    } finally {
      setS('saving', false);
    }
  }

  async function saveAmbientBackdrop(next: boolean) {
    if (desktop) {
      await patchConfig({ chatAmbientBackdropEnabled: next }, true);
      return;
    }
    if (s.saving()) return;
    setS({ saving: true, toast: null });
    try {
      await setChatAmbientBackdropEnabled(next);
      showSaved();
    } catch {
      showError(t('filesView.toast.saveFailed'));
    } finally {
      setS('saving', false);
    }
  }

  const brandDirty = () => {
    const confirmed = brandValue();
    const draft = brandDraft();
    return confirmed !== null && draft !== null && draft !== confirmed.sidebarBrandName;
  };
  const brandInputValue = () => brandDraft() ?? brandValue()?.sidebarBrandName ?? '';
  const brandDisabled = () => s.saving() || !brandValue() || brandReadBusy() || !state.current();

  const typoDirty = () => {
    const base = initialTypography();
    const draft = s.typo();
    return (
      draft.fontSize !== base.fontSize ||
      draft.codeFontSize !== base.codeFontSize ||
      draft.editorFontSize !== base.editorFontSize ||
      draft.padding !== base.padding
    );
  };

  const hasUnsavedChanges = () => typoDirty() || brandDirty();
  const saveDisabled = () =>
    s.saving() ||
    !hasUnsavedChanges() ||
    (typoDirty() && (state.busy() || !state.ready())) ||
    (brandDirty() && (!brandOwner?.snapshot() || brandReadBusy()));

  async function saveChanges() {
    const op = state.operation();
    if (!op?.current() || saveDisabled()) return;

    const saveBrand = brandDirty();
    const saveTypo = typoDirty();
    const base = initialTypography();
    const draft = s.typo();

    let fontSize: number = TYPOGRAPHY_DEFAULTS.fontSize;
    let codeFontSize: number = TYPOGRAPHY_DEFAULTS.codeFontSize;
    let editorFontSize: number = TYPOGRAPHY_DEFAULTS.editorFontSize;
    let padding: number = TYPOGRAPHY_DEFAULTS.padding;

    if (saveTypo) {
      const parsedFontSize = parseBoundedInt(draft.fontSize, 50, 200);
      if (parsedFontSize === null) {
        showError(`${t('settings.yuri.visual.field.interfaceFontSize')}: 50–200`);
        return;
      }
      const parsedCodeFontSize = parseBoundedInt(draft.codeFontSize, 50, 200);
      if (parsedCodeFontSize === null) {
        showError(`${t('settings.yuri.visual.field.codeFontSize')}: 50–200`);
        return;
      }
      const parsedEditorFontSize = parseBoundedInt(draft.editorFontSize, 9, 32);
      if (parsedEditorFontSize === null) {
        showError(`${t('settings.yuri.visual.field.editorFontSize')}: 9–32`);
        return;
      }
      const parsedPadding = parseBoundedInt(draft.padding, 50, 200);
      if (parsedPadding === null) {
        showError(`${t('settings.yuri.visual.field.spacingDensity')}: 50–200`);
        return;
      }
      fontSize = parsedFontSize;
      codeFontSize = parsedCodeFontSize;
      editorFontSize = parsedEditorFontSize;
      padding = parsedPadding;
    }

    const capturedBrandOwner = brandOwner;
    const capturedTransportID = brandTransportID;
    const submittedBrand = brandDraft();
    const submittedBrandRev = brandDraftRevision;
    if (saveBrand && (!capturedBrandOwner?.snapshot() || typeof submittedBrand !== 'string')) {
      showError(t('filesView.toast.saveFailed'));
      return;
    }

    setS({ saving: true, toast: null });
    try {
      if (saveBrand && capturedBrandOwner && typeof submittedBrand === 'string') {
        await capturedBrandOwner.save({ sidebarBrandName: submittedBrand });
        if (!pageAlive || !op.current() || brandOwner !== capturedBrandOwner || brandTransportID !== capturedTransportID) {
          return;
        }
        if (brandDraftRevision === submittedBrandRev) {
          brandDraft.set(null);
        }
      }
      if (saveTypo && desktop) {
        const values = { fontSize, padding, codeFontSize, editorFontSize };
        const changed = (Object.keys(values) as (keyof TypographyDraft)[]).filter(key => draft[key] !== base[key]);
        await desktop.save(Object.fromEntries(changed.map(key => [key, values[key]])), op.current);
        if (!op.current()) return;
        const settings = desktop.merge(s.settings());
        setS({ settings, typo: initialTypography(settings) });
      } else if (saveTypo) {
        if (draft.codeFontSize !== base.codeFontSize) {
          await saveDeviceCodeFontSize(codeFontSize);
        }
        if (draft.editorFontSize !== base.editorFontSize) {
          await saveDeviceEditorFontSize(editorFontSize);
        }
        const hostPatch: Row = {};
        if (draft.fontSize !== base.fontSize) hostPatch.fontSize = fontSize;
        if (draft.padding !== base.padding) hostPatch.padding = padding;
        if (Object.keys(hostPatch).length) {
          await op.transaction('/api/config/settings', 'PUT', hostPatch);
          if (!op.current()) return;
          const confirmed = settingsObject(await op.request('/api/config/settings'));
          if (!op.current()) return;
          setS('settings', confirmed);
          await refreshNativeAppearance();
        }
        if (op.current()) {
          setS('typo', initialTypography());
        }
      }
      if (op.current()) {
        showSaved();
      }
    } catch {
      if (op.current()) showError(t('filesView.toast.saveFailed'));
    } finally {
      setS('saving', false);
    }
  }

  const busy = () => state.busy() || s.saving() || !state.ready();
  const themeMode = () => desktop?.mode() ?? nativeAppearanceModeFromSettings(s.settings());
  const ambientBackdropEnabled = () =>
    desktop ? desktop.preferences().chatAmbientBackdropEnabled !== false : chatAmbientBackdropEnabled();
  const monoFont = () => text(s.settings().monoFont) || DEFAULT_MONO_FONT;
  const followUp = () => (text(s.settings().followUpBehavior) === 'steer' ? 'steer' : 'queue');
  const renderMode = () => (text(s.settings().chatRenderMode) === 'live' ? 'live' : 'sorted');
  const showReasoning = () => s.settings().showReasoningTraces === true;
  const allowSubagentPrompt = () => deviceChatPreferences()?.allowPromptingSubagentSessions === true;
  const questionAutoDelegate = () => s.settings().questionAutoDelegateEnabled !== false;

  const languageItems = () =>
    (Object.keys(LANGUAGE_LABELS) as (keyof typeof LANGUAGE_LABELS)[]).map(value => ({
      value,
      title: t(LANGUAGE_LABELS[value]),
    }));

  const resetBtnClass = () =>
    isDesktop()
      ? 'h-7 w-7 items-center justify-center rounded-md hover:bg-accent active:bg-accent disabled:opacity-40'
      : 'size-9 items-center justify-center rounded-full active:bg-accent disabled:opacity-40';

  const setTypoField = (key: keyof TypographyDraft, value: string) =>
    setS('typo', { ...s.typo(), [key]: value });

  return (
    <View class="flex-1">
      <Scroll
        ref={scroll}
        onScroll={navigation.onScroll}
        class="flex-1"
        contentStyle={settingsPageContent()}
        onScrollDragEnd={settingsPullToRefresh(() => {
          void load();
          if (isDesktop() && !brandValue()) void reloadBrand();
        })}
      >
        <SettingsPageActions register={props.registerHeader}>
          <SettingsConfirmButton
            inNavigationBar={!!props.registerHeader}
            testID="settings-general-save"
            label={t('settings.common.actions.saveChanges')}
            disabled={saveDisabled()}
            onPress={() => { void saveChanges(); }}
          />
        </SettingsPageActions>

        {/* 1. Appearance & Language */}
        <SettingsGroup
          label={t('settings.page.appearance.title')}
          actions={
            <SettingsHeaderIconButton
              testID="settings-reload-themes"
              placement="group"
              accessibilityLabel={t('settings.yuri.visual.actions.reloadThemes')}
              disabled={s.themeBusy()}
              onPress={() => { void loadThemes(); }}
            >
              <Icon name="refresh" size={isDesktop() ? 14 : 16} />
            </SettingsHeaderIconButton>
          }
        >
          <SettingsTarget id="appearance.theme-mode" target={props.target} onReveal={navigation.reveal}>
            <SettingsRow label={t('settings.yuri.visual.section.colorMode')}>
              <SettingsPreferenceSegments
                testID="settings-general-theme-mode"
                label={t('settings.yuri.visual.section.colorMode')}
                value={themeMode()}
                disabled={busy()}
                items={(['system', 'light', 'dark'] as const).map(value => ({
                  value,
                  title: t(`settings.yuri.visual.option.themeMode.${value}`),
                }))}
                onChange={next => { void changeThemeMode(next as 'system' | 'light' | 'dark'); }}
              />
            </SettingsRow>
          </SettingsTarget>

          <SettingsTarget id="appearance.light-theme" target={props.target} onReveal={navigation.reveal}>
            <SettingsRow separated label={t('settings.yuri.visual.field.lightTheme')}>
              <SettingsSelect
                testID="settings-theme-light"
                searchable
                label={t('settings.yuri.visual.field.selectLightThemeAria')}
                value={themeValue('light')}
                items={themeItems('light')}
                disabled={busy() || s.themeBusy()}
                onChange={next => { void selectTheme('light', next); }}
              />
            </SettingsRow>
          </SettingsTarget>

          <SettingsTarget id="appearance.dark-theme" target={props.target} onReveal={navigation.reveal}>
            <SettingsRow separated label={t('settings.yuri.visual.field.darkTheme')}>
              <SettingsSelect
                testID="settings-theme-dark"
                searchable
                label={t('settings.yuri.visual.field.selectDarkThemeAria')}
                value={themeValue('dark')}
                items={themeItems('dark')}
                disabled={busy() || s.themeBusy()}
                onChange={next => { void selectTheme('dark', next); }}
              />
            </SettingsRow>
          </SettingsTarget>

          <SettingsTarget id="appearance.chat-ambient-backdrop" target={props.target} onReveal={navigation.reveal}>
            <SettingsToggleRow
              separated
              testID="settings-general-ambient-backdrop"
              label={t('settings.yuri.visual.field.chatAmbientBackdrop')}
              checked={ambientBackdropEnabled()}
              disabled={desktop ? busy() : s.saving()}
              onChange={next => { void saveAmbientBackdrop(next); }}
            />
          </SettingsTarget>

          <SettingsTarget id="appearance.language" target={props.target} onReveal={navigation.reveal}>
            <SettingsRow separated label={t('settings.appearance.language.label')}>
              <SettingsSelect
                testID="settings-general-language"
                label={t('settings.appearance.language.label')}
                value={language()}
                items={languageItems()}
                disabled={s.saving()}
                onChange={next => { void changeLanguage(next); }}
              />
            </SettingsRow>
          </SettingsTarget>

          <If when={isDesktop()}>
            <SettingsTarget id="appearance.sidebar-brand" target={props.target} onReveal={navigation.reveal}>
              <SettingsRow
                separated
                label={t('settings.yuri.visual.field.sidebarBrand')}
                description={t('settings.yuri.visual.field.sidebarBrandHint')}
              >
                <If
                  when={!!brandValue()}
                  else={<If when={!brandReadBusy()}><SettingsValue>—</SettingsValue></If>}
                >
                  <View class="flex-row items-center gap-1">
                    <SettingsTextInput
                      testID="settings-basics-sidebarBrandName"
                      accessibilityLabel={t('settings.yuri.visual.field.sidebarBrandAria')}
                      bordered
                      inputStyle={{ width: 160 }}
                      autoCapitalize="none"
                      autoCorrect={false}
                      maxLength={64}
                      value={brandInputValue()}
                      disabled={brandDisabled()}
                      onChange={next => {
                        brandDraftRevision += 1;
                        brandDraft.set(next);
                      }}
                      onSubmit={() => { void saveChanges(); }}
                    />
                    <Button
                      testID="settings-reset-sidebarBrandName"
                      accessibilityLabel={t('settings.common.actions.reset')}
                      class={resetBtnClass()}
                      disabled={brandDisabled() || brandInputValue() === DEFAULT_SIDEBAR_BRAND_NAME}
                      onPress={() => {
                        brandDraftRevision += 1;
                        brandDraft.set(DEFAULT_SIDEBAR_BRAND_NAME);
                      }}
                    >
                      <Icon name="restart" size={13} />
                    </Button>
                  </View>
                </If>
              </SettingsRow>
            </SettingsTarget>
          </If>
        </SettingsGroup>

        {/* 2. Typography & Spacing (dedicated section for font & size controls) */}
        <SettingsGroup label={t('settings.yuri.visual.section.spacingAndLayout')}>
          <SettingsTarget id="appearance.code-font" target={props.target} onReveal={navigation.reveal}>
            <SettingsRow label={t('settings.yuri.visual.field.codeFont')}>
              <View class="flex-row items-center gap-1">
                <SettingsSelect
                  testID="settings-general-code-font"
                  label={t('settings.yuri.visual.field.codeFont')}
                  value={monoFont()}
                  items={CODE_FONT_OPTIONS.map(o => ({ value: o.id, title: o.label }))}
                  disabled={busy()}
                  onChange={next => { void patchConfig({ monoFont: next }, true); }}
                />
                <Button
                  testID="settings-reset-monoFont"
                  accessibilityLabel={t('settings.yuri.visual.actions.resetCodeFontAria')}
                  class={resetBtnClass()}
                  disabled={busy() || monoFont() === DEFAULT_MONO_FONT}
                  onPress={() => { void patchConfig({ monoFont: DEFAULT_MONO_FONT }, true); }}
                >
                  <Icon name="restart" size={isDesktop() ? 13 : 14} />
                </Button>
              </View>
            </SettingsRow>
          </SettingsTarget>

          <SettingsTarget id="appearance.font-size" target={props.target} onReveal={navigation.reveal}>
            <SettingsRow separated label={t('settings.yuri.visual.field.interfaceFontSize')}>
              <View class="flex-row items-center gap-1">
                <SettingsTextInput
                  testID="settings-general-fontSize"
                  accessibilityLabel={t('settings.yuri.visual.field.interfaceFontSize')}
                  accessibilityDescription="50–200"
                  keyboardType="decimal-pad"
                  suffix={isDesktop() ? '%' : undefined}
                  inputStyle={isDesktop() ? { width: 76 } : undefined}
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={s.typo().fontSize}
                  disabled={busy()}
                  onChange={next => setTypoField('fontSize', next)}
                />
                <If when={!isDesktop()}><Text class="text-xs text-muted-foreground">%</Text></If>
                <Button
                  testID="settings-reset-fontSize"
                  accessibilityLabel={t('settings.yuri.visual.actions.resetFontSizeAria')}
                  class={resetBtnClass()}
                  disabled={busy()}
                  onPress={() => setTypoField('fontSize', String(TYPOGRAPHY_DEFAULTS.fontSize))}
                >
                  <Icon name="restart" size={isDesktop() ? 13 : 14} />
                </Button>
              </View>
            </SettingsRow>
          </SettingsTarget>

          <SettingsTarget id="appearance.code-font-size" target={props.target} onReveal={navigation.reveal}>
            <SettingsRow separated label={t('settings.yuri.visual.field.codeFontSize')}>
              <View class="flex-row items-center gap-1">
                <SettingsTextInput
                  testID="settings-general-codeFontSize"
                  accessibilityLabel={t('settings.yuri.visual.field.codeFontSize')}
                  accessibilityDescription="50–200"
                  keyboardType="decimal-pad"
                  suffix={isDesktop() ? '%' : undefined}
                  inputStyle={isDesktop() ? { width: 76 } : undefined}
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={s.typo().codeFontSize}
                  disabled={busy()}
                  onChange={next => setTypoField('codeFontSize', next)}
                />
                <If when={!isDesktop()}><Text class="text-xs text-muted-foreground">%</Text></If>
                <Button
                  testID="settings-reset-codeFontSize"
                  accessibilityLabel={t('settings.yuri.visual.actions.resetCodeFontSizeAria')}
                  class={resetBtnClass()}
                  disabled={busy()}
                  onPress={() => setTypoField('codeFontSize', String(TYPOGRAPHY_DEFAULTS.codeFontSize))}
                >
                  <Icon name="restart" size={isDesktop() ? 13 : 14} />
                </Button>
              </View>
            </SettingsRow>
          </SettingsTarget>

          <SettingsTarget id="appearance.editor-font-size" target={props.target} onReveal={navigation.reveal}>
            <SettingsRow separated label={t('settings.yuri.visual.field.editorFontSize')}>
              <View class="flex-row items-center gap-1">
                <SettingsTextInput
                  testID="settings-general-editorFontSize"
                  accessibilityLabel={t('settings.yuri.visual.field.editorFontSize')}
                  accessibilityDescription="9–32"
                  keyboardType="decimal-pad"
                  inputStyle={isDesktop() ? { width: 68 } : undefined}
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={s.typo().editorFontSize}
                  disabled={busy()}
                  onChange={next => setTypoField('editorFontSize', next)}
                />
                <Button
                  testID="settings-reset-editorFontSize"
                  accessibilityLabel={t('settings.yuri.visual.actions.resetEditorFontSizeAria')}
                  class={resetBtnClass()}
                  disabled={busy()}
                  onPress={() => setTypoField('editorFontSize', String(TYPOGRAPHY_DEFAULTS.editorFontSize))}
                >
                  <Icon name="restart" size={isDesktop() ? 13 : 14} />
                </Button>
              </View>
            </SettingsRow>
          </SettingsTarget>

          <SettingsTarget id="appearance.spacing-density" target={props.target} onReveal={navigation.reveal}>
            <SettingsRow separated label={t('settings.yuri.visual.field.spacingDensity')}>
              <View class="flex-row items-center gap-1">
                <SettingsTextInput
                  testID="settings-general-padding"
                  accessibilityLabel={t('settings.yuri.visual.field.spacingDensity')}
                  accessibilityDescription="50–200"
                  keyboardType="decimal-pad"
                  suffix={isDesktop() ? '%' : undefined}
                  inputStyle={isDesktop() ? { width: 76 } : undefined}
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={s.typo().padding}
                  disabled={busy()}
                  onChange={next => setTypoField('padding', next)}
                />
                <If when={!isDesktop()}><Text class="text-xs text-muted-foreground">%</Text></If>
                <Button
                  testID="settings-reset-padding"
                  accessibilityLabel={t('settings.yuri.visual.actions.resetSpacingAria')}
                  class={resetBtnClass()}
                  disabled={busy()}
                  onPress={() => setTypoField('padding', String(TYPOGRAPHY_DEFAULTS.padding))}
                >
                  <Icon name="restart" size={isDesktop() ? 13 : 14} />
                </Button>
              </View>
            </SettingsRow>
          </SettingsTarget>
        </SettingsGroup>

        {/* 3. Chat Interaction */}
        <SettingsGroup label={t('settings.page.chat.title')}>
          <SettingsTarget id="chat.follow-up-behavior" target={props.target} onReveal={navigation.reveal}>
            <SettingsRow
              label={t('settings.yuri.visual.field.followUpBehavior')}
              description={t('settings.yuri.visual.field.followUpBehaviorDescription')}
            >
              <SettingsPreferenceSegments
                testID="settings-general-follow-up"
                label={t('settings.yuri.visual.field.followUpBehavior')}
                value={followUp()}
                disabled={busy()}
                items={[
                  { value: 'steer', title: t('settings.yuri.visual.option.followUpBehavior.steer.label') },
                  { value: 'queue', title: t('settings.yuri.visual.option.followUpBehavior.queue.label') },
                ]}
                onChange={next => { void patchConfig({ followUpBehavior: next }, true); }}
              />
            </SettingsRow>
          </SettingsTarget>

          <SettingsTarget id="chat.render-mode" target={props.target} onReveal={navigation.reveal}>
            <SettingsRow
              separated
              label={t('settings.yuri.visual.section.chatRenderMode')}
              description={t(`settings.yuri.visual.option.chatRenderMode.${renderMode()}.description`)}
            >
              <SettingsPreferenceSegments
                testID="settings-general-render-mode"
                label={t('settings.yuri.visual.section.chatRenderModeAria')}
                value={renderMode()}
                disabled={busy()}
                items={[
                  { value: 'sorted', title: t('settings.yuri.visual.option.chatRenderMode.sorted.label') },
                  { value: 'live', title: t('settings.yuri.visual.option.chatRenderMode.live.label') },
                ]}
                onChange={next => { void patchConfig({ chatRenderMode: next }, true); }}
              />
            </SettingsRow>
          </SettingsTarget>

          <SettingsTarget id="chat.reasoning-traces" target={props.target} onReveal={navigation.reveal}>
            <SettingsToggleRow
              separated
              testID="settings-general-reasoning-traces"
              label={t('settings.yuri.visual.field.showReasoningTraces')}
              checked={showReasoning()}
              disabled={busy()}
              onChange={next => { void patchConfig({ showReasoningTraces: next }, true); }}
            />
          </SettingsTarget>

          <SettingsTarget id="chat.subagent-read-only-banner" target={props.target} onReveal={navigation.reveal}>
            <SettingsToggleRow
              separated
              testID="settings-general-subagent-prompt"
              label={t('settings.yuri.visual.field.allowPromptingSubagentSessions')}
              checked={allowSubagentPrompt()}
              disabled={s.saving()}
              onChange={next => { void saveAllowSubagentPrompt(next); }}
            />
          </SettingsTarget>

          <SettingsTarget id="chat.question-auto-delegate" target={props.target} onReveal={navigation.reveal}>
            <SettingsToggleRow
              separated
              testID="settings-general-question-delegate"
              label={t('settings.chat.questionDelegate.label')}
              description={t('settings.chat.questionDelegate.description')}
              checked={questionAutoDelegate()}
              disabled={busy()}
              onChange={next => { void patchConfig({ questionAutoDelegateEnabled: next }); }}
            />
          </SettingsTarget>
        </SettingsGroup>
      </Scroll>

      <If when={state.busy() && !state.ready()}>
        <SettingsSheetLoading active={pageCurrent()} />
      </If>
      <NativeToast testID="settings-general-toast" active={pageCurrent()} message={s.toast()} />
    </View>
  );
}
