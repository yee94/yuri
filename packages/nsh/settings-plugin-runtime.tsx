import { cleanup, Clipboard, effect, lifecycle, reduceMotion, signal, Text, token, untracked, View, type JSX } from 'nsh';
import { Button, TextView } from 'nsh/base';
import { t } from './i18n';
import { nativeCodeTextViewStyles, nativeDensity } from './appearance';
import { Icon } from './Icon';
import { navigationIconActionClass } from './navigation-actions';
import { text, type Row } from './model';
import { SettingsPageActions, SettingsFeedback, SettingsGroup, SettingsIconTile, SettingsRow, SETTINGS_ICON_TONES, settingsActionCompact, settingsPageLifetime, settingsPalette, settingsType, type SettingsHeaderRegistration, type SettingsOperation } from './settings-controls';
import { findRuntimeMatches, nativePluginRegistryWarning, nativePluginRewrite, nativePluginTarget, readNativePluginInventory, readNativePluginRegistry, reloadNativePlugins, resolveEffectivePluginVersion, resolveLoadState, resolveUpdateFlag, splitPluginSpec, updateNativePlugin, type PluginRuntimeInfo } from './settings-plugin-runtime-core';

export function SettingsPluginRuntime(props: { item: Row; directory?: string; active?: boolean; disabled: boolean; registerHeader?: SettingsHeaderRegistration; headerActions: (reload: JSX.Element) => JSX.Element; onUpdated: (spec?: string) => void; onBusy: (value: boolean) => void }) {
  const state = settingsPageLifetime(), registryState = settingsPageLifetime();

  const directory = props.directory;
  const current = () => state.current() && props.directory === directory;
  const inventory = signal<PluginRuntimeInfo[] | null>(null), registry = signal<Row | null>(null), expanded = signal(false);
  const reloading = signal(false), checking = signal(false), updating = signal(false);
  effect(() => { const busy = state.busy() || registryState.busy(); untracked(() => props.onBusy(busy)); });
  cleanup(() => props.onBusy(false));
  const target = () => nativePluginTarget(props.item);
  const isFile = () => !!props.item.file;
  const isPackage = () => target()?.kind === 'package';
  const currentRegistry = () => { const selected = target(); return selected?.kind === 'package' && registry()?.spec === selected.target ? registry() : null; };
  const matches = () => { const selected = target(); return selected && inventory() ? findRuntimeMatches(selected, inventory()!) : []; };
  const load = () => resolveLoadState(matches());
  const failure = () => { const value = load(); return value.kind === 'failed' ? value : null; };
  const update = () => resolveUpdateFlag(matches());
  const available = () => isPackage() && (update() !== 'none' || !!nativePluginRewrite(currentRegistry()));
  const registryWarning = () => nativePluginRegistryWarning(currentRegistry());
  const spec = () => isFile()
    ? { name: text(props.item.fileName) || text(props.item.filename) || text(props.item.id), version: null }
    : splitPluginSpec(text(props.item.spec), props.item.parsedKind === 'npm' || isPackage());
  const effectiveVersion = () => inventory() ? resolveEffectivePluginVersion(matches()) : null;
  async function snapshot(check = false, operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (!(operation.current() && current())) return;
    const next = await readNativePluginInventory(operation.request, directory, check);
    if ((operation.current() && current())) { inventory.set(next); state.ready.set(true); }
  }
  async function readRegistry(operation: SettingsOperation | null = state.operation(), refresh = false) {
    if (!operation?.current()) return;
    const selected = target();
    if (selected?.kind !== 'package' || !(operation.current() && current())) return;
    await registryState.perform(async (lane) => {
      const next = await readNativePluginRegistry(lane.request, selected.target, directory, refresh);
      if ((lane.current() && current()) && registryState.current()) registry.set(next);
    });
  }
  void state.perform((operation) => snapshot(undefined, operation));
  void readRegistry();
  state.observeOperation(operation => { if (operation) { void state.perform(lane => snapshot(false, lane), operation); void readRegistry(operation); } });
  registryState.observeOperation(operation => { if (operation) void readRegistry(); });
  async function reload() {
    if (props.disabled || !current()) return;
    reloading.set(true);
    try {
      await state.perform(async operation => {
        await reloadNativePlugins(operation.request, operation.current);
        if (!operation.current()) return;
        state.notice.set(t('settings.plugins.page.toast.reloaded'));
        await snapshot(undefined, operation);
      });
    } finally { reloading.set(false); }
  }
  async function checkUpdates() {
    if (props.disabled || !current() || !isPackage()) return;
    checking.set(true);
    try {
      await state.perform(async operation => {
        await snapshot(true, operation);
        await readRegistry(operation, true);
      });
    } finally { checking.set(false); }
  }
  async function updatePackage() {
    if (props.disabled || !current()) return;
    updating.set(true);
    try {
      await state.perform(async operation => {
        const selected = target();
        if (!selected || !available()) return;
        const rewrite = nativePluginRewrite(currentRegistry());
        const result = await updateNativePlugin(operation.request, selected, text(props.item.id), currentRegistry(), directory, operation.current);
        if (!(operation.current() && current())) return;
        props.onUpdated(rewrite || undefined);
        if (rewrite) registry.set(null);
        if (result.warning) state.error.set(result.warning);
        else state.notice.set(t('settings.plugins.update.toast.done', { name: text(props.item.spec) }));
        await snapshot(undefined, operation);
        await readRegistry(operation);
      });
    } finally { updating.set(false); }
  }
  async function copyFailure() {
    const operation = state.operation(), error = failure()?.error;
    if (!operation?.current() || !error) return;
    try {
      await Clipboard.writeText(error);
      if (operation.current()) state.notice.set(t('settings.plugins.status.failed.copied'));
    } catch {
      if (operation.current()) state.error.set(t('settings.plugins.status.failed.copyFailed'));
    }
  }
  const statusKind = (): 'loading' | 'unknown' | 'active' | 'failed' | 'notReported' => {
    if (!inventory()) return state.ready() ? 'unknown' : 'loading';
    if (!target()) return 'unknown';
    return load().kind;
  };
  const statusText = () => {
    switch (statusKind()) {
      case 'loading': return t('common.loading');
      case 'unknown': return t('settings.plugins.status.unknown.title');
      case 'failed': return t('settings.plugins.status.failed.title');
      case 'notReported': return t('settings.plugins.status.notReported.title');
      case 'active': {
        const version = effectiveVersion();
        return version ? t('settings.plugins.status.loadedVersion', { version }) : t('settings.plugins.status.loaded');
      }
    }
  };
  const statusBadgeColors = () => {
    const palette = settingsPalette();
    switch (statusKind()) {
      case 'active': return { bg: palette.onlineBg, fg: palette.onlineText, dot: palette.onlineDot };
      case 'failed': return { bg: 'rgba(255, 59, 48, 0.14)', fg: palette.badgeDot, dot: palette.badgeDot };
      case 'notReported': return { bg: palette.offlineBg, fg: palette.offlineText, dot: palette.offlineDot };
      default: return { bg: palette.inset, fg: palette.secondaryLabel, dot: palette.value };
    }
  };
  const registryWarningDescription = () => {
    switch (registryWarning()?.kind) {
      case 'npm-network': return t('settings.plugins.registry.badge.network.tooltip');
      case 'npm-missing-version': return t('settings.plugins.registry.banner.invalid.missingVersion');
      case 'npm-missing-package': return t('settings.plugins.registry.banner.invalid.missingPackage');
      case 'npm-malformed': return t('settings.plugins.registry.banner.invalid.malformed');
      case 'path-missing': return t('settings.plugins.registry.banner.invalid.pathMissing');
      case 'path-unreadable': return t('settings.plugins.registry.banner.invalid.pathUnreadable');
      default: return '';
    }
  };
  const errorLines = () => (failure()?.error || '').split('\n');
  const scopeLabel = () => props.item.scope === 'project'
    ? t(isFile() ? 'settings.plugins.sidebar.group.projectFiles' : 'settings.plugins.sidebar.group.projectEntries')
    : t(isFile() ? 'settings.plugins.sidebar.group.userFiles' : 'settings.plugins.sidebar.group.userEntries');
  const isUpdatingNow = () => updating() || update() === 'updating';
  const latestVersion = () => text(currentRegistry()?.latestVersion);
  const headerButtonClass = () => navigationIconActionClass(props.registerHeader ? 'group' : 'sheet');
  const spin = () => props.active !== false && lifecycle() === 'active' && !reduceMotion();
  return <>
    <SettingsPageActions register={props.registerHeader}>{props.headerActions(
      <Button testID="plugin-reload" class={headerButtonClass()}
        accessibilityLabel={t('settings.plugins.page.action.reload')}
        disabled={!current() || props.disabled || state.busy()}
        onPress={() => { void reload(); }}>
        <If when={reloading()} else={<Icon name="refresh" size={18} />}>
          <View class={spin() ? 'animate-spin' : undefined} style={{ width: 18, height: 18 }}><Icon name="loader-4" size={18} /></View>
        </If>
      </Button>
    )}</SettingsPageActions>
    <SettingsFeedback state={state} />
    <SettingsFeedback state={registryState} />
    <SettingsGroup label={t(isFile() ? 'settings.plugins.page.header.file' : 'settings.plugins.page.header.entry')}>
      <SettingsRow layout="stacked">
        <View class="flex-row items-center min-w-0" style={nativeDensity().settings.rowColumns}>
          <SettingsIconTile
            icon={isFile() ? 'file-text' : isPackage() ? 'plug' : 'folder'}
            gradient={SETTINGS_ICON_TONES.plugins}
            size={40}
            iconSize={20}
            radius={11}
          />
          <View class="flex-1 min-w-0" style={nativeDensity().settings.rowCopy}>
            <Text class="font-semibold" style={{ ...settingsType('label'), fontWeight: '600', color: settingsPalette().label, numberOfLines: 1 }}>{spec().name}</Text>
            <View class="flex-row flex-wrap items-center gap-2">
              <View class="flex-row items-center gap-1.5 rounded-full" style={{ paddingHorizontal: 8, paddingVertical: 2, backgroundColor: statusBadgeColors().bg }}>
                <If when={statusKind() === 'loading'} else={<View accessible={false} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusBadgeColors().dot }} />}>
                  <View class={spin() ? 'animate-spin' : undefined} style={{ width: 10, height: 10 }}><Icon name="loader-4" size={10} color={statusBadgeColors().fg} /></View>
                </If>
                <Text style={{ ...settingsType('helper'), fontWeight: '500', color: statusBadgeColors().fg }}>{statusText()}</Text>
              </View>
              <Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{scopeLabel()}</Text>
            </View>
          </View>
          <If when={isPackage()}>
            <Button testID="plugin-check-updates" class={settingsActionCompact}
              disabled={props.disabled || state.busy() || registryState.busy()}
              onPress={() => { void checkUpdates(); }}>
              <View class="flex-row items-center gap-1.5">
                <If when={checking()}>
                  <View class={spin() ? 'animate-spin' : undefined} style={{ width: 14, height: 14 }}><Icon name="loader-4" size={14} /></View>
                </If>
                <Text class="text-sm font-medium text-foreground">{t('settings.plugins.sidebar.actions.refresh')}</Text>
              </View>
            </Button>
          </If>
        </View>
      </SettingsRow>
      <If when={statusKind() === 'notReported' || statusKind() === 'unknown'}>
        <SettingsRow separated
          description={t(statusKind() === 'notReported' ? 'settings.plugins.status.notReported.description' : 'settings.plugins.status.unknown.description')} />
      </If>
      <If when={!!failure()}>
        <SettingsRow layout="stacked" separated>
          <TextView document={{ blocks: [{ type: 'codeBlock', code: (expanded() ? errorLines() : errorLines().slice(0, 2)).join('\n') }] }} selectable styles={nativeCodeTextViewStyles()} class="text-sm text-foreground" />
          <If when={!!failure()?.ref}><Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{t('settings.plugins.status.failed.ref', { ref: failure()?.ref || '' })}</Text></If>
          <View class="flex-row flex-wrap items-center justify-end gap-2">
            <If when={errorLines().length > 2}>
              <Button class={settingsActionCompact} onPress={() => expanded.set(!expanded())}>
                <Text class="text-sm font-medium text-foreground">{expanded() ? t('settings.plugins.status.failed.collapse') : t('settings.plugins.status.failed.expand', { count: errorLines().length })}</Text>
              </Button>
            </If>
            <Button testID="plugin-copy-error" class={settingsActionCompact} onPress={() => { void copyFailure(); }}>
              <Text class="text-sm font-medium text-foreground">{t('settings.plugins.status.failed.copy')}</Text>
            </Button>
          </View>
        </SettingsRow>
      </If>
      <If when={!!registryWarning()}>
        <SettingsRow separated
          label={registryWarning()?.kind === 'npm-network' ? undefined : t('settings.plugins.registry.banner.invalid.title')}
          description={registryWarningDescription()}>
          <Icon name={registryWarning()?.kind === 'npm-network' ? 'cloud-off' : registryWarning()?.tone === 'warning' ? 'alert' : 'error-warning'}
            size={18} color={registryWarning()?.tone === 'error' ? token('destructive') : registryWarning()?.tone === 'warning' ? settingsPalette().offlineDot : settingsPalette().secondaryLabel} />
        </SettingsRow>
      </If>
      <If when={available()}>
        <SettingsRow separated
          label={isUpdatingNow()
            ? (latestVersion() ? t('settings.plugins.update.running.toVersion', { version: latestVersion() }) : t('settings.plugins.update.running'))
            : (latestVersion() ? t('settings.plugins.update.available.toVersion', { version: latestVersion() }) : t('settings.plugins.update.available.title'))}
          description={!latestVersion() && !isUpdatingNow() ? t('settings.plugins.update.available.description') : undefined}>
          <Button testID="plugin-update" class={settingsActionCompact}
            disabled={props.disabled || state.busy() || registryState.busy() || isUpdatingNow()}
            onPress={() => { void updatePackage(); }}>
            <View class="flex-row items-center gap-1.5">
              <If when={isUpdatingNow()}>
                <View class={spin() ? 'animate-spin' : undefined} style={{ width: 14, height: 14 }}><Icon name="loader-4" size={14} /></View>
              </If>
              <Text class="text-sm font-medium text-foreground">{isUpdatingNow() ? t('settings.plugins.update.running') : t('settings.plugins.update.action')}</Text>
            </View>
          </Button>
        </SettingsRow>
      </If>
    </SettingsGroup>
  </>;
}
