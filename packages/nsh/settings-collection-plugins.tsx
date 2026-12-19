import { platform, Text, View } from 'nsh';
import { token } from './appearance-colors';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { nativeDensity } from './appearance';
import { Icon } from './Icon';
import { text, type Row } from './model';
import { createStore, SettingsActionButton, SettingsFeedback, SettingsGroup, SettingsPluginIcon, SettingsRow, settingsPageLifetime, settingsPalette, settingsRowColumnsGeometry, settingsRowGeometry, settingsType, settingsWideSurface, type SettingsOperation } from './settings-controls';
import { createCollectionPluginUpdates } from './settings-collection-plugins-core';
import { pluginItemInfo, readNativePluginInventory, readNativePluginRegistries, type PluginRuntimeInfo } from './settings-plugin-runtime-core';
import { notifyGuiPluginsChanged } from './gui-live-refresh';

export function SettingsCollectionPlugins(props: { rows: Row[]; ready: boolean; directory?: string; selectedEntity?: string; current: () => boolean; onUpdated: () => void; onOpen: (item: Row) => void }) {
  const isDesktop = () => platform?.desktop === true;
  const state = settingsPageLifetime(props.current), registryState = settingsPageLifetime(props.current);
  const [s, setS] = createStore({ inventory: null as PluginRuntimeInfo[] | null, registries: {} as Record<string, Row>, revision: 0, updatingAll: false });
  let batch: ReturnType<typeof createCollectionPluginUpdates> | undefined, lastSpecsKey = '';

  const loadRegistries = async (items: Row[], op: SettingsOperation | null = registryState.operation()) => {
    const specs = items.filter(i => !i.file).map(i => text(i.spec)).filter(Boolean);
    if (op?.current() && specs.length) await registryState.perform(async lane => { const next = await readNativePluginRegistries(lane.request, specs, props.directory); if (lane.current()) setS('registries', next); }, op);
  };
  const load = async (op: SettingsOperation | null = state.operation()) => {
    if (!op?.current()) return;
    await state.perform(async lane => {
      if (batch) { await batch.reconcile(lane); if (lane.current()) setS('revision', s.revision() + 1); }
      const next = await readNativePluginInventory(lane.request, props.directory);
      if (lane.current()) setS('inventory', next);
    }, op);
  };
  void load();
  if (props.ready) void loadRegistries(props.rows);
  state.observeOperation(op => { if (op) void load(op); });
  registryState.observeOperation(op => { if (op && props.ready) void loadRegistries(props.rows, op); });

  const results = () => { s.revision(); return batch?.results() || []; };
  const registryOf = (item: Row) => item.file ? null : s.registries()[text(item.spec)] || null;
  const infoOf = (item: Row) => pluginItemInfo(item, s.inventory(), registryOf(item));
  const orderedRows = () => {
    if (props.ready) {
      const key = props.rows.filter(i => !i.file).map(i => text(i.spec)).filter(Boolean).sort().join('\n');
      if (key && key !== lastSpecsKey) { lastSpecsKey = key; void loadRegistries(props.rows); }
    }
    return [...props.rows].sort((a, b) => Number(!!a.file) - Number(!!b.file) || Number(a.scope === 'project') - Number(b.scope === 'project'));
  };
  const updatableCount = () => props.rows.filter(item => { const m = infoOf(item); return m.isPackage && (m.update === 'available' || !!m.rewrite); }).length;

  const itemMeta = (item: Row) => {
    const m = infoOf(item), reg = registryOf(item), p = settingsPalette();
    const latest = reg?.kind === 'npm-ok' && reg.hasUpdate === true && typeof reg.latestVersion === 'string' ? reg.latestVersion : null;
    const failed = s.inventory() && m.load.kind === 'failed' ? m.load : null;
    const warn = m.registryWarning && m.registryWarning.kind !== 'npm-network' ? m.registryWarning : null;
    const subtitle = m.update === 'updating' ? (latest ? t('settings.plugins.update.running.toVersion', { version: latest }) : t('settings.plugins.update.running'))
      : failed ? (failed.error.split('\n')[0] || t('settings.plugins.status.failed.title'))
      : latest ? t('settings.plugins.update.available.toVersion', { version: latest })
      : m.update === 'available' ? t('settings.plugins.update.available.title')
      : warn ? t('settings.plugins.registry.banner.invalid.title') : item.scope === 'project' ? t(m.scopeKey) : undefined;
    const subColor = failed ? p.badgeDot : (latest || m.update !== 'none') ? p.accent : warn ? (warn.tone === 'error' ? p.badgeDot : p.offlineDot) : p.secondaryLabel;
    return { ...m, name: m.spec.name, subtitle, subColor, dotColor: failed ? token('destructive') : (latest || m.update !== 'none') ? p.accent : undefined };
  };

  const runUpdateAll = () => {
    setS('updatingAll', true);
    void state.perform(async lane => {
      try {
        batch ??= createCollectionPluginUpdates(lane.request, props.current, props.directory);
        await batch.update(props.rows, lane);
        if (!lane.current()) return;
        setS('revision', s.revision() + 1); notifyGuiPluginsChanged(lane.scope); props.onUpdated();
        const next = await readNativePluginInventory(lane.request, props.directory);
        if (lane.current()) setS('inventory', next);
        await loadRegistries(props.rows);
      } finally { setS('updatingAll', false); }
    });
  };

  return <><SettingsFeedback state={state} />
    <If when={results().some(r => r.state === 'unknown')}><SettingsGroup><SettingsRow label={t('settings.yuri.sessionRetention.result.uncertain')}><SettingsActionButton compact label={t('chat.questionDelegate.retry')} disabled={state.busy()} onPress={() => { void load(); }} /></SettingsRow></SettingsGroup></If>
    <If when={props.ready}><SettingsGroup label={props.rows.length ? `${t('settings.plugins.sidebar.title')} · ${props.rows.length}` : t('settings.plugins.sidebar.title')}
      actions={<If when={updatableCount() > 0 || s.updatingAll()}><SettingsActionButton testID="plugins-update-all" compact label={t('settings.plugins.sidebar.actions.updateAll')} spinning={s.updatingAll()} active={props.current()} disabled={state.busy() || !props.ready} onPress={runUpdateAll} /></If>}>
      <Each of={orderedRows()} key={i => text(i.id) || text(i.spec) || text(i.fileName) || text(i.filename)}>{(item, i) => {
        const meta = () => itemMeta(item());
        const wide = () => settingsWideSurface();
        const selected = () => (isDesktop() || wide()) && !!props.selectedEntity && props.selectedEntity === (text(item().id) || text(item().name));
        return <SettingsRow separated={i() > 0} dividerInset={isDesktop() || wide() ? 0 : nativeDensity().settings.navigationDividerInset} layout="flush">
          <Button class="w-full active:opacity-70" accessibilityLabel={meta().name}
            style={selected() ? { backgroundColor: wide() ? token('accent') : settingsPalette().rowHover } : undefined}
            hoverStyle={isDesktop() ? { backgroundColor: settingsPalette().rowHover } : undefined}
            onPress={() => props.onOpen(item())}>
            <View class="flex-row items-center min-w-0" style={{ ...settingsRowGeometry(), ...settingsRowColumnsGeometry() }}>
              <SettingsPluginIcon icon={meta().icon} imageSource={meta().imageSource} size={isDesktop() ? 20 : wide() ? 22 : 28} statusDotColor={meta().dotColor} />
              <View class="flex-1 min-w-0" style={{ gap: nativeDensity().settings.rowCopy.gap }}>
                <Text style={{ ...settingsType('label'), color: settingsPalette().label, numberOfLines: 1 }}>{meta().name}</Text>
                <If when={!!meta().subtitle}><Text style={{ ...settingsType('helper'), color: meta().subColor, numberOfLines: 1 }}>{meta().subtitle}</Text></If>
              </View>
              <If when={!!meta().version}><Text class="shrink-0" style={{ ...settingsType('helper'), color: settingsPalette().value, fontVariant: ['tabular-nums'] }}>{meta().version}</Text></If>
              <Icon name="arrow-right-s" size={16} color={settingsPalette().chevron} />
            </View>
          </Button>
        </SettingsRow>;
      }}</Each>
      <If when={!props.rows.length}><SettingsRow label={t('settings.plugins.sidebar.empty.title')} description={t('settings.plugins.sidebar.empty.description')} /></If>
    </SettingsGroup></If>
    <If when={results().length > 0}><SettingsGroup><Each of={results()} key={r => r.id}>{(r, i) => <SettingsRow separated={i() > 0} label={r().state === 'updated' ? t('settings.plugins.update.toast.done', { name: r().id }) : r().id} description={r().message || (r().state === 'updated' ? undefined : t('settings.plugins.status.unknown.description'))} />}</Each></SettingsGroup></If>
  </>;
}
