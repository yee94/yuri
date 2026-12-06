import { lifecycle, reduceMotion, signal, Text, token, View } from 'nsh';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { nativeDensity } from './appearance';
import { Icon } from './Icon';
import { text, type Row } from './model';
import { SettingsFeedback, SettingsGroup, SettingsIconTile, SettingsRow, SETTINGS_ICON_TONES, settingsActionCompact, settingsPageLifetime, settingsPalette, settingsType, type SettingsOperation } from './settings-controls';
import { createCollectionPluginUpdates } from './settings-collection-plugins-core';
import { findRuntimeMatches, nativePluginRegistryWarning, nativePluginRewrite, nativePluginTarget, readNativePluginInventory, readNativePluginRegistries, resolveLoadState, resolveEffectivePluginVersion, resolveUpdateFlag, splitPluginSpec, type PluginRuntimeInfo } from './settings-plugin-runtime-core';

export function SettingsCollectionPlugins(props: { rows: Row[]; ready: boolean; directory?: string; current: () => boolean; onUpdated: () => void; onOpen: (item: Row) => void }) {
  const state = settingsPageLifetime(props.current), registryState = settingsPageLifetime(props.current);
  const inventory = signal<PluginRuntimeInfo[] | null>(null), registries = signal<Record<string, Row>>({}), revision = signal(0), updatingAll = signal(false);
  let batch: ReturnType<typeof createCollectionPluginUpdates> | undefined;
  const loadRegistries = async (items: Row[], operation: SettingsOperation | null = registryState.operation()) => {
    if (!operation?.current()) return;
    const specs = items.filter(item => !item.file).map(item => text(item.spec)).filter(Boolean);
    if (!specs.length) return;
    await registryState.perform(async lane => {
      const next = await readNativePluginRegistries(lane.request, specs, props.directory);
      if (lane.current()) registries.set(next);
    }, operation);
  };
  const load = async (operation: SettingsOperation | null = state.operation()) => {
    if (!operation?.current()) return;
    await state.perform(async lane => {
      if (batch) { await batch.reconcile(lane); if (lane.current()) revision.set(revision() + 1); }
      const next = await readNativePluginInventory(lane.request, props.directory);
      if (lane.current()) inventory.set(next);
    }, operation);
  };
  void load();
  if (props.ready) void loadRegistries(props.rows);
  state.observeOperation(operation => { if (operation) void load(operation); });
  registryState.observeOperation(operation => { if (operation && props.ready) void loadRegistries(props.rows, operation); });
  let lastSpecsKey = '';
  const ensureRegistries = () => {
    if (!props.ready) return;
    const key = props.rows.filter(item => !item.file).map(item => text(item.spec)).filter(Boolean).sort().join('\n');
    if (key && key !== lastSpecsKey) { lastSpecsKey = key; void loadRegistries(props.rows); }
  };
  const matches = (item: Row) => { const target = nativePluginTarget(item); return target && inventory() ? findRuntimeMatches(target, inventory()!) : []; };
  const results = () => { revision(); return batch?.results() || []; };
  const registryOf = (item: Row) => item.file ? null : registries()[text(item.spec)] || null;
  const hasUpdate = (item: Row) => {
    const target = nativePluginTarget(item);
    if (target?.kind !== 'package') return false;
    return resolveUpdateFlag(matches(item)) === 'available' || !!nativePluginRewrite(registryOf(item));
  };
  const orderedRows = () => {
    ensureRegistries();
    const entries = props.rows.filter(item => !item.file);
    const files = props.rows.filter(item => !!item.file);
    return [
      ...entries.filter(item => item.scope !== 'project'),
      ...entries.filter(item => item.scope === 'project'),
      ...files.filter(item => item.scope !== 'project'),
      ...files.filter(item => item.scope === 'project'),
    ];
  };
  const updatableCount = () => props.rows.filter(hasUpdate).length;
  const itemMeta = (item: Row) => {
    const isFile = !!item.file;
    const target = nativePluginTarget(item);
    const isPackage = target?.kind === 'package';
    const spec = isFile
      ? { name: text(item.fileName) || text(item.filename) || text(item.id), version: null }
      : splitPluginSpec(text(item.spec), item.parsedKind === 'npm' || isPackage);
    const runtime = matches(item);
    const loadState = inventory() ? resolveLoadState(runtime) : null;
    const version = inventory() ? resolveEffectivePluginVersion(runtime) : null;
    const reg = registryOf(item);
    const latest = reg?.kind === 'npm-ok' && reg.hasUpdate === true && typeof reg.latestVersion === 'string' ? reg.latestVersion : null;
    const regWarning = nativePluginRegistryWarning(reg);
    const updateFlag = resolveUpdateFlag(runtime);
    const subtitle = updateFlag === 'updating'
      ? (latest ? t('settings.plugins.update.running.toVersion', { version: latest }) : t('settings.plugins.update.running'))
      : loadState?.kind === 'failed' ? (loadState.error.split('\n')[0] || t('settings.plugins.status.failed.title'))
      : latest ? t('settings.plugins.update.available.toVersion', { version: latest })
      : updateFlag === 'available' ? t('settings.plugins.update.available.title')
      : regWarning && regWarning.kind !== 'npm-network' ? t('settings.plugins.registry.banner.invalid.title')
      : item.scope === 'project' ? t(isFile ? 'settings.plugins.sidebar.group.projectFiles' : 'settings.plugins.sidebar.group.projectEntries')
      : undefined;
    const subtitleTone: 'error' | 'accent' | 'warning' | 'muted' = loadState?.kind === 'failed' ? 'error'
      : (latest || updateFlag !== 'none') ? 'accent'
      : regWarning && regWarning.kind !== 'npm-network' ? (regWarning.tone === 'error' ? 'error' : 'warning')
      : 'muted';
    const dotColor = loadState?.kind === 'failed' ? token('destructive')
      : (latest || updateFlag !== 'none') ? settingsPalette().accent
      : undefined;
    return { isFile, isPackage, name: spec.name, version, subtitle, subtitleTone, dotColor };
  };
  const label = (item: Row) => text(item.spec) || text(item.fileName) || text(item.filename);
  const runUpdateAll = () => {
    updatingAll.set(true);
    void state.perform(async lane => {
      try {
        if (!batch) batch = createCollectionPluginUpdates(lane.request, props.current, props.directory);
        await batch.update(props.rows, lane);
        if (!lane.current()) return;
        revision.set(revision() + 1); props.onUpdated();
        const next = await readNativePluginInventory(lane.request, props.directory); if (lane.current()) inventory.set(next);
        await loadRegistries(props.rows);
      } finally { updatingAll.set(false); }
    });
  };
  const updateAll = () => (
    <If when={updatableCount() > 0 || updatingAll()}>
      <Button testID="plugins-update-all" class={settingsActionCompact} disabled={state.busy() || !props.ready} onPress={runUpdateAll}>
        <View class="flex-row items-center gap-1.5">
          <If when={updatingAll()}>
            <View class={props.current() && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined} style={{ width: 14, height: 14 }}><Icon name="loader-4" size={14} /></View>
          </If>
          <Text class="text-sm font-medium text-foreground">{t('settings.plugins.sidebar.actions.updateAll')}</Text>
        </View>
      </Button>
    </If>
  );
  return <><SettingsFeedback state={state} />
    <If when={results().some(result => result.state === 'unknown')}>
      <SettingsGroup>
        <SettingsRow label={t('settings.yuri.sessionRetention.result.uncertain')}>
          <Button class={settingsActionCompact} disabled={state.busy()} onPress={() => { void load(); }}>
            <Text class="text-sm font-medium text-foreground">{t('chat.questionDelegate.retry')}</Text>
          </Button>
        </SettingsRow>
      </SettingsGroup>
    </If>
    <If when={props.ready}>
      <SettingsGroup label={props.rows.length ? `${t('settings.plugins.sidebar.title')} · ${props.rows.length}` : t('settings.plugins.sidebar.title')} actions={updateAll()}>
        <Each of={orderedRows()} key={item => text(item.id) || label(item)}>{(item, index) => {
          const meta = () => itemMeta(item());
          const subColor = () => {
            const palette = settingsPalette();
            switch (meta().subtitleTone) {
              case 'error': return palette.badgeDot;
              case 'accent': return palette.accent;
              case 'warning': return palette.offlineDot;
              default: return palette.secondaryLabel;
            }
          };
          return <SettingsRow separated={index() > 0} dividerInset={nativeDensity().settings.navigationDividerInset} layout="flush">
            <Button class="w-full active:opacity-70" accessibilityLabel={meta().name} onPress={() => props.onOpen(item())}>
              <View class="flex-row items-center min-w-0" style={{ ...nativeDensity().settings.row, ...nativeDensity().settings.rowColumns }}>
                <SettingsIconTile
                  icon={meta().isFile ? 'file-text' : meta().isPackage ? 'plug' : 'folder'}
                  gradient={SETTINGS_ICON_TONES.plugins}
                  size={30}
                  iconSize={16}
                  radius={8.5}
                  statusDotColor={meta().dotColor}
                />
                <View class="flex-1 min-w-0" style={nativeDensity().settings.rowCopy}>
                  <Text style={{ ...settingsType('label'), color: settingsPalette().label, numberOfLines: 1 }}>{meta().name}</Text>
                  <If when={!!meta().subtitle}>
                    <Text style={{ ...settingsType('helper'), color: subColor(), numberOfLines: 1 }}>{meta().subtitle}</Text>
                  </If>
                </View>
                <If when={!!meta().version}>
                  <Text class="shrink-0" style={{ ...settingsType('helper'), color: settingsPalette().value, fontVariant: ['tabular-nums'] }}>{meta().version}</Text>
                </If>
                <Icon name="arrow-right-s" size={16} color={settingsPalette().chevron} />
              </View>
            </Button>
          </SettingsRow>;
        }}</Each>
        <If when={!props.rows.length}><SettingsRow label={t('settings.plugins.sidebar.empty.title')} description={t('settings.plugins.sidebar.empty.description')} /></If>
      </SettingsGroup>
    </If>
    <If when={results().length > 0}>
      <SettingsGroup><Each of={results()} key={result => result.id}>{(result, index) =>
        <SettingsRow separated={index() > 0} label={result().state === 'updated' ? t('settings.plugins.update.toast.done', { name: result().id }) : result().id}
          description={result().message || (result().state === 'updated' ? undefined : t('settings.plugins.status.unknown.description'))} />}
      </Each></SettingsGroup>
    </If>
  </>;
}
