import { effect, Scroll, Text, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createStore } from './kit';
import { useDesktopWindowActions } from './desktop-state';
import {
  DESKTOP_BTN_TRANSITION,
  DesktopModalOverlay,
  DesktopSpinner,
} from './desktop-motion';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopGlassSegmentThumbStyle,
  desktopGlassSegmentTrackStyle,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';
import {
  applyConfigSync,
  computeGroupCounterpartDeletes,
  countSelectedItems,
  defaultSelectionsFromInventory,
  formatSyncBytes,
  inspectConfigSync,
  isInventoryEmpty,
  type ConfigSyncDirection,
  type ConfigSyncInspection,
  type ConfigSyncRunRecord,
  type ConfigSyncSelections,
  type ConfigSyncTarget,
} from './desktop-config-sync-core';

function formatRunTimestamp(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '';
  }
}

function emptySelections(): ConfigSyncSelections {
  return {
    files: [],
    directories: [],
    agentsRoot: false,
    providerCredentials: false,
    magpie: false,
  };
}

function CheckboxPill(props: { checked: boolean; disabled?: boolean }) {
  const p = () => desktopPalette();
  return (
    <View
      style={{
        width: 15,
        height: 15,
        borderRadius: 4,
        borderWidth: 1,
        borderColor: props.checked ? p().foreground : desktopGlassDividerColor(),
        backgroundColor: props.checked ? p().foreground : 'transparent',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        opacity: props.disabled ? 0.5 : 1,
      }}
    >
      <If when={props.checked}>
        <Icon name="check" size={10} color={p().background} />
      </If>
    </View>
  );
}

function StatusBadge(props: { overwrite: boolean }) {
  const p = () => desktopPalette();
  const color = () => (props.overwrite ? p().warning : p().success);
  return (
    <View
      style={{
        paddingHorizontal: 6,
        paddingVertical: 1.5,
        borderRadius: 5,
        flexShrink: 0,
        backgroundColor: desktopColorWithAlpha(color(), p().dark ? 0.15 : 0.11),
      }}
    >
      <Text style={{ fontSize: 10, fontWeight: '500', color: color() }}>
        {props.overwrite
          ? t('settings.remoteInstances.page.sync.status.overwrite')
          : t('settings.remoteInstances.page.sync.status.add')}
      </Text>
    </View>
  );
}

export function DesktopConfigSyncDialog(props: {
  target: () => ConfigSyncTarget | null;
  onClose: () => void;
}) {
  const { desktopShowToast } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const alive = createActive(undefined, false);
  let inspectToken = 0;

  const [st, setSt] = createStore({
    direction: 'push' as ConfigSyncDirection,
    loading: false,
    applying: false,
    error: '' as string,
    inspection: null as ConfigSyncInspection | null,
    selections: emptySelections(),
    runs: [] as ConfigSyncRunRecord[],
    historyOpen: false,
  });

  async function runInspect(target: ConfigSyncTarget, direction: ConfigSyncDirection) {
    const token = ++inspectToken;
    setSt({
      direction,
      loading: true,
      error: '',
      inspection: null,
      selections: emptySelections(),
    });
    try {
      const result = await inspectConfigSync(target, direction);
      if (!alive() || token !== inspectToken) return;
      setSt({
        loading: false,
        inspection: result,
        selections: defaultSelectionsFromInventory(result.sourceInventory),
        runs: result.runs,
      });
    } catch (err) {
      if (!alive() || token !== inspectToken) return;
      const msg = err instanceof Error ? err.message : String(err);
      setSt({
        loading: false,
        error: msg || 'inspect_failed',
      });
    }
  }

  effect(() => {
    const target = props.target();
    if (!target) {
      inspectToken++;
      untracked(() => {
        setSt({
          direction: 'push',
          loading: false,
          applying: false,
          error: '',
          inspection: null,
          selections: emptySelections(),
          runs: [],
          historyOpen: false,
        });
      });
      return;
    }
    untracked(() => {
      void runInspect(target, 'push');
    });
  });

  const switchDirection = (next: ConfigSyncDirection) => {
    const target = props.target();
    if (!target || st.applying() || st.direction() === next) return;
    void runInspect(target, next);
  };

  const toggleFile = (filePath: string) => {
    if (st.applying()) return;
    const prev = st.selections();
    const exists = prev.files.includes(filePath);
    setSt('selections', {
      ...prev,
      files: exists ? prev.files.filter(f => f !== filePath) : [...prev.files, filePath],
    });
  };

  const toggleDir = (dirPath: string) => {
    if (st.applying()) return;
    const prev = st.selections();
    const exists = prev.directories.includes(dirPath);
    setSt('selections', {
      ...prev,
      directories: exists ? prev.directories.filter(d => d !== dirPath) : [...prev.directories, dirPath],
    });
  };

  const toggleBooleanField = (field: 'agentsRoot' | 'providerCredentials' | 'magpie') => {
    if (st.applying()) return;
    const prev = st.selections();
    setSt('selections', { ...prev, [field]: !prev[field] });
  };

  const toggleAllStandard = () => {
    const insp = st.inspection();
    if (!insp || st.applying()) return;
    const inv = insp.sourceInventory;
    const prev = st.selections();
    const total = inv.files.length + inv.directories.length + (inv.agentsRoot !== null ? 1 : 0);
    const current = prev.files.length + prev.directories.length + (prev.agentsRoot ? 1 : 0);
    if (current >= total) {
      setSt('selections', { ...prev, files: [], directories: [], agentsRoot: false });
    } else {
      setSt('selections', {
        ...prev,
        files: inv.files.map(f => f.path),
        directories: inv.directories.map(d => d.path),
        agentsRoot: inv.agentsRoot !== null,
      });
    }
  };

  async function handleApply() {
    const target = props.target();
    const inspection = st.inspection();
    if (!target || !inspection || st.applying() || st.loading()) return;
    const selections = st.selections();
    if (countSelectedItems(selections) === 0) return;

    setSt({ applying: true, error: '' });
    try {
      const res = await applyConfigSync(target, st.direction(), selections);
      if (!alive()) return;
      setSt({ applying: false, runs: res.runs });
      desktopShowToast(t('settings.remoteInstances.page.sync.toast.success'), 'success');
      // Refresh inspection snapshot so destination statuses reflect the applied sync.
      void runInspect(target, st.direction());
    } catch (err) {
      if (!alive()) return;
      const msg = err instanceof Error ? err.message : String(err);
      setSt({ applying: false, error: msg || 'sync_failed' });
      desktopShowToast(t('settings.remoteInstances.page.sync.toast.failed'), 'error');
    }
  }

  const destExistingSet = () => new Set(st.inspection()?.destinationExisting ?? []);
  const counterpartDeletesCount = () => {
    const insp = st.inspection();
    if (!insp) return 0;
    return computeGroupCounterpartDeletes(st.selections().files, insp.destinationExisting).length;
  };
  const selectedCount = () => countSelectedItems(st.selections());
  const canApply = () =>
    !st.loading() && !st.applying() && st.inspection() !== null && selectedCount() > 0;

  return (
    <DesktopModalOverlay
      testID="desktop-config-sync-dialog"
      open={() => props.target() !== null}
      onClose={() => { if (!st.applying()) props.onClose(); }}
      zIndex={96}
      padding={28}
    >
      {() => {
        const target = () => props.target();
        const remoteLabel = () => target()?.label?.trim() || '';
        const localLabel = () => t('settings.remoteInstances.clientAuth.addDevice.target.local');
        const latestRun = () => st.runs()[0] ?? null;

        return (
          <View
            style={{
              ...desktopGlassModalStyle(20),
              width: 540,
              maxWidth: '92%',
              maxHeight: '88%',
              overflow: 'hidden',
              flexDirection: 'column',
            }}
          >
            {/* Header + visual direction switcher (pinned, never compressed) */}
            <View
              style={{
                paddingHorizontal: 18,
                paddingTop: 14,
                paddingBottom: 12,
                borderBottomWidth: 0.5,
                borderBottomColor: desktopGlassDividerColor(),
                gap: 10,
                flexShrink: 0,
              }}
            >
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <Text style={{ fontSize: 14.5, fontWeight: '600', color: p().foreground }}>
                  {t('settings.remoteInstances.sidebar.actions.syncConfig')}
                </Text>

                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                  <Button
                    testID="desktop-config-sync-refresh"
                    accessibilityLabel={t('desktopHostSwitcher.actions.refresh')}
                    disabled={st.loading() || st.applying()}
                    style={{
                      ...desktopIconButtonStyle('ghost', 'sm'),
                      opacity: st.loading() || st.applying() ? 0.45 : 1,
                    }}
                    hoverStyle={st.loading() || st.applying() ? undefined : desktopIconButtonHoverStyle('ghost')}
                    activeStyle={st.loading() || st.applying() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                    onPress={() => {
                      const current = target();
                      if (current) void runInspect(current, st.direction());
                    }}
                  >
                    <Icon name="refresh" size={13} color={p().mutedForeground} />
                  </Button>

                  <If when={!st.applying()}>
                    <Button
                      testID="desktop-config-sync-close"
                      accessibilityLabel={t('mobile.surface.closeAria')}
                      style={desktopIconButtonStyle('ghost', 'sm')}
                      hoverStyle={desktopIconButtonHoverStyle('ghost')}
                      activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                      onPress={props.onClose}
                    >
                      <Icon name="close" size={14} color={p().mutedForeground} />
                    </Button>
                  </If>
                </View>
              </View>

              {/* Compact bidirectional transfer selector: This desktop -> Remote vs Remote -> This desktop */}
              <View style={{ ...desktopGlassSegmentTrackStyle(10), width: '100%' }}>
                <Button
                  testID="desktop-config-sync-dir-push"
                  disabled={st.applying()}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    height: 30,
                    paddingHorizontal: 10,
                    borderRadius: 7,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                    ...(st.direction() === 'push' ? desktopGlassSegmentThumbStyle(7) : {}),
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  onPress={() => switchDirection('push')}
                >
                  <If
                    when={remoteLabel().length > 0}
                    else={() => (
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: st.direction() === 'push' ? '600' : '400',
                          color: st.direction() === 'push' ? p().foreground : p().mutedForeground,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {t('settings.remoteInstances.page.sync.direction.push')}
                      </Text>
                    )}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: st.direction() === 'push' ? '600' : '400',
                        color: st.direction() === 'push' ? p().foreground : p().mutedForeground,
                        flexShrink: 0,
                      }}
                    >
                      {localLabel()}
                    </Text>
                    <Icon
                      name="arrow-right"
                      size={12}
                      color={st.direction() === 'push' ? p().foreground : p().mutedForeground}
                    />
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: st.direction() === 'push' ? '600' : '400',
                        color: st.direction() === 'push' ? p().foreground : p().mutedForeground,
                        flexShrink: 1,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {remoteLabel()}
                    </Text>
                  </If>
                </Button>

                <Button
                  testID="desktop-config-sync-dir-pull"
                  disabled={st.applying()}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    height: 30,
                    paddingHorizontal: 10,
                    borderRadius: 7,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                    ...(st.direction() === 'pull' ? desktopGlassSegmentThumbStyle(7) : {}),
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  onPress={() => switchDirection('pull')}
                >
                  <If
                    when={remoteLabel().length > 0}
                    else={() => (
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: st.direction() === 'pull' ? '600' : '400',
                          color: st.direction() === 'pull' ? p().foreground : p().mutedForeground,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {t('settings.remoteInstances.page.sync.direction.pull')}
                      </Text>
                    )}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: st.direction() === 'pull' ? '600' : '400',
                        color: st.direction() === 'pull' ? p().foreground : p().mutedForeground,
                        flexShrink: 1,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {remoteLabel()}
                    </Text>
                    <Icon
                      name="arrow-right"
                      size={12}
                      color={st.direction() === 'pull' ? p().foreground : p().mutedForeground}
                    />
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: st.direction() === 'pull' ? '600' : '400',
                        color: st.direction() === 'pull' ? p().foreground : p().mutedForeground,
                        flexShrink: 0,
                      }}
                    >
                      {localLabel()}
                    </Text>
                  </If>
                </Button>
              </View>
            </View>

            {/* Scrollable body — flexShrink: 1 + bounded maxHeight ensures AppKit sizes naturally without clipping */}
            <Scroll
              style={{ flexShrink: 1, maxHeight: 420 }}
              contentStyle={{ paddingHorizontal: 18, paddingVertical: 14, gap: 14 }}
            >
              <If when={st.loading()}>
                <View
                  testID="desktop-config-sync-loading"
                  style={{
                    paddingVertical: 32,
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 10,
                  }}
                >
                  <DesktopSpinner name="refresh" size={18} color={p().mutedForeground} spinning />
                  <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                    {t('settings.remoteInstances.page.sync.step.compareRemote')}
                  </Text>
                </View>
              </If>

              <If when={!st.loading() && Boolean(st.error())}>
                <View
                  testID="desktop-config-sync-error"
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 10,
                    borderRadius: 10,
                    borderWidth: 0.5,
                    borderColor: desktopColorWithAlpha(p().error, 0.35),
                    backgroundColor: desktopColorWithAlpha(p().error, p().dark ? 0.14 : 0.08),
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <Icon name="error-warning" size={15} color={p().error} />
                  <Text style={{ flex: 1, fontSize: 12, color: p().error }}>
                    {t('settings.remoteInstances.page.sync.state.error', { message: st.error() })}
                  </Text>
                </View>
              </If>

              <If when={!st.loading() && st.inspection() !== null}>
                {() => {
                  const insp = () => st.inspection()!;
                  const inv = () => insp().sourceInventory;
                  const standardTotal = () =>
                    inv().files.length + inv().directories.length + (inv().agentsRoot !== null ? 1 : 0);
                  const standardSelected = () =>
                    st.selections().files.length +
                    st.selections().directories.length +
                    (st.selections().agentsRoot ? 1 : 0);
                  const sensitiveTotal = () =>
                    (inv().providerCredentials !== null ? 1 : 0) + (inv().magpie !== null ? 1 : 0);
                  const sensitiveSelected = () =>
                    (st.selections().providerCredentials ? 1 : 0) + (st.selections().magpie ? 1 : 0);

                  return (
                    <If
                      when={!isInventoryEmpty(inv())}
                      else={() => (
                        <View
                          testID="desktop-config-sync-empty"
                          style={{
                            paddingVertical: 28,
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}
                        >
                          <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                            {t('settings.remoteInstances.page.sync.state.empty')}
                          </Text>
                        </View>
                      )}
                    >
                      <View style={{ gap: 14 }}>
                        {/* Group 1: Standard config (files, directories, ~/.agents) */}
                        <If when={standardTotal() > 0}>
                          <View style={{ gap: 6 }}>
                            <View
                              style={{
                                flexDirection: 'row',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 8,
                              }}
                            >
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                <Text style={{ fontSize: 11.5, fontWeight: '600', color: p().mutedForeground }}>
                                  {t('settings.remoteInstances.page.sync.scope.title')}
                                </Text>
                                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                                  {standardSelected()}/{standardTotal()}
                                </Text>
                              </View>
                              <Button
                                testID="desktop-config-sync-toggle-all"
                                disabled={st.applying()}
                                style={{
                                  paddingHorizontal: 6,
                                  paddingVertical: 2,
                                  borderRadius: 6,
                                  opacity: st.applying() ? 0.45 : 1,
                                }}
                                hoverStyle={st.applying() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                                onPress={toggleAllStandard}
                              >
                                <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>
                                  {standardSelected() >= standardTotal()
                                    ? t('settings.skills.catalog.installFromRepo.actions.selectNone')
                                    : t('settings.skills.catalog.installFromRepo.actions.selectAll')}
                                </Text>
                              </Button>
                            </View>

                            <View
                              style={{
                                borderRadius: 10,
                                borderWidth: 0.5,
                                borderColor: desktopGlassDividerColor(),
                                backgroundColor: desktopGlassInsetFill(),
                                overflow: 'hidden',
                              }}
                            >
                              <Each of={inv().files} key={f => f.path}>
                                {(file, idx) => {
                                  const checked = () => st.selections().files.includes(file().path);
                                  const overwrite = () => destExistingSet().has(file().path);
                                  return (
                                    <Button
                                      testID={`desktop-config-sync-file-${file().path}`}
                                      disabled={st.applying()}
                                      style={{
                                        paddingHorizontal: 12,
                                        paddingVertical: 9,
                                        borderTopWidth: idx() > 0 ? 0.5 : 0,
                                        borderTopColor: desktopGlassDividerColor(),
                                        flexDirection: 'row',
                                        alignItems: 'center',
                                        gap: 9,
                                      }}
                                      hoverStyle={st.applying() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                                      onPress={() => toggleFile(file().path)}
                                    >
                                      <CheckboxPill checked={checked()} disabled={st.applying()} />
                                      <Icon name="file-text" size={13.5} color={p().mutedForeground} />
                                      <Text
                                        style={{
                                          flex: 1,
                                          minWidth: 0,
                                          fontSize: 12.5,
                                          fontFamily: 'monospace',
                                          color: p().foreground,
                                          numberOfLines: 1,
                                          textOverflow: 'ellipsis',
                                        }}
                                      >
                                        {file().path}
                                      </Text>
                                      <Text style={{ fontSize: 11, color: p().mutedForeground, flexShrink: 0 }}>
                                        {formatSyncBytes(file().bytes)}
                                      </Text>
                                      <StatusBadge overwrite={overwrite()} />
                                    </Button>
                                  );
                                }}
                              </Each>

                              <Each of={inv().directories} key={d => d.path}>
                                {(dir, idx) => {
                                  const checked = () => st.selections().directories.includes(dir().path);
                                  const overwrite = () => destExistingSet().has(dir().path);
                                  const hasTopBorder = () => inv().files.length > 0 || idx() > 0;
                                  return (
                                    <Button
                                      testID={`desktop-config-sync-dir-${dir().path}`}
                                      disabled={st.applying()}
                                      style={{
                                        paddingHorizontal: 12,
                                        paddingVertical: 9,
                                        borderTopWidth: hasTopBorder() ? 0.5 : 0,
                                        borderTopColor: desktopGlassDividerColor(),
                                        flexDirection: 'row',
                                        alignItems: 'center',
                                        gap: 9,
                                      }}
                                      hoverStyle={st.applying() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                                      onPress={() => toggleDir(dir().path)}
                                    >
                                      <CheckboxPill checked={checked()} disabled={st.applying()} />
                                      <Icon name="folder" size={13.5} color={p().mutedForeground} />
                                      <Text
                                        style={{
                                          flex: 1,
                                          minWidth: 0,
                                          fontSize: 12.5,
                                          fontFamily: 'monospace',
                                          color: p().foreground,
                                          numberOfLines: 1,
                                          textOverflow: 'ellipsis',
                                        }}
                                      >
                                        {dir().path}/
                                      </Text>
                                      <Text style={{ fontSize: 11, color: p().mutedForeground, flexShrink: 0 }}>
                                        {t('settings.remoteInstances.page.sync.section.agentsRootCount', {
                                          count: dir().fileCount,
                                        })}{' '}
                                        · {formatSyncBytes(dir().bytes)}
                                      </Text>
                                      <StatusBadge overwrite={overwrite()} />
                                    </Button>
                                  );
                                }}
                              </Each>

                              <If when={inv().agentsRoot !== null}>
                                <Button
                                  testID="desktop-config-sync-agents-root"
                                  disabled={st.applying()}
                                  style={{
                                    paddingHorizontal: 12,
                                    paddingVertical: 9,
                                    borderTopWidth:
                                      inv().files.length > 0 || inv().directories.length > 0 ? 0.5 : 0,
                                    borderTopColor: desktopGlassDividerColor(),
                                    flexDirection: 'row',
                                    alignItems: 'center',
                                    gap: 9,
                                  }}
                                  hoverStyle={st.applying() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                                  onPress={() => toggleBooleanField('agentsRoot')}
                                >
                                  <CheckboxPill checked={st.selections().agentsRoot} disabled={st.applying()} />
                                  <Icon name="folder-tree" size={13.5} color={p().mutedForeground} />
                                  <Text
                                    style={{
                                      flex: 1,
                                      minWidth: 0,
                                      fontSize: 12.5,
                                      fontWeight: '500',
                                      color: p().foreground,
                                      numberOfLines: 1,
                                      textOverflow: 'ellipsis',
                                    }}
                                  >
                                    {t('settings.remoteInstances.page.sync.section.agentsRoot')}
                                  </Text>
                                  <Text style={{ fontSize: 11, color: p().mutedForeground, flexShrink: 0 }}>
                                    {t('settings.remoteInstances.page.sync.section.agentsRootCount', {
                                      count: inv().agentsRoot?.fileCount ?? 0,
                                    })}{' '}
                                    · {formatSyncBytes(inv().agentsRoot?.bytes ?? 0)}
                                  </Text>
                                  <StatusBadge overwrite={insp().destinationAgentsRootExists} />
                                </Button>
                              </If>
                            </View>
                          </View>
                        </If>

                        {/* Group 2: Sensitive credentials & Magpie (opt-in, default unchecked) */}
                        <If when={sensitiveTotal() > 0}>
                          <View style={{ gap: 6 }}>
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                              <Icon name="lock" size={11} color={p().mutedForeground} />
                              <Text style={{ fontSize: 11.5, fontWeight: '600', color: p().mutedForeground }}>
                                {t('settings.providers.page.connectionDetails.source.authCredentials')}
                              </Text>
                              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                                {sensitiveSelected()}/{sensitiveTotal()}
                              </Text>
                            </View>

                            <View
                              style={{
                                borderRadius: 10,
                                borderWidth: 0.5,
                                borderColor: desktopGlassDividerColor(),
                                backgroundColor: desktopGlassInsetFill(),
                                overflow: 'hidden',
                              }}
                            >
                              <If when={inv().providerCredentials !== null}>
                                <Button
                                  testID="desktop-config-sync-credentials"
                                  disabled={st.applying()}
                                  style={{
                                    paddingHorizontal: 12,
                                    paddingVertical: 9,
                                    flexDirection: 'row',
                                    alignItems: 'center',
                                    gap: 9,
                                  }}
                                  hoverStyle={st.applying() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                                  onPress={() => toggleBooleanField('providerCredentials')}
                                >
                                  <CheckboxPill
                                    checked={st.selections().providerCredentials}
                                    disabled={st.applying()}
                                  />
                                  <Icon name="key" size={13.5} color={p().mutedForeground} />
                                  <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                                    <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                                      {t('settings.remoteInstances.page.sync.section.providerCredentials')}
                                      {(inv().providerCredentials?.count ?? 0) > 0
                                        ? ` (${inv().providerCredentials!.count})`
                                        : ''}
                                    </Text>
                                    <Text
                                      style={{
                                        fontSize: 11,
                                        color: p().mutedForeground,
                                        numberOfLines: 1,
                                        textOverflow: 'ellipsis',
                                      }}
                                    >
                                      {t('settings.remoteInstances.page.sync.hint.providerCredentials')}
                                    </Text>
                                  </View>
                                  <StatusBadge overwrite={insp().destinationProviderCredentialsExists} />
                                </Button>
                              </If>

                              <If when={inv().magpie !== null}>
                                <Button
                                  testID="desktop-config-sync-magpie"
                                  disabled={st.applying()}
                                  style={{
                                    paddingHorizontal: 12,
                                    paddingVertical: 9,
                                    borderTopWidth: inv().providerCredentials !== null ? 0.5 : 0,
                                    borderTopColor: desktopGlassDividerColor(),
                                    flexDirection: 'row',
                                    alignItems: 'center',
                                    gap: 9,
                                  }}
                                  hoverStyle={st.applying() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                                  onPress={() => toggleBooleanField('magpie')}
                                >
                                  <CheckboxPill checked={st.selections().magpie} disabled={st.applying()} />
                                  <Icon name="shield-keyhole" size={13.5} color={p().mutedForeground} />
                                  <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                                    <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                                      {t('settings.remoteInstances.page.sync.section.magpie')}
                                    </Text>
                                    <Text
                                      style={{
                                        fontSize: 11,
                                        color: p().mutedForeground,
                                        numberOfLines: 1,
                                        textOverflow: 'ellipsis',
                                      }}
                                    >
                                      {t('settings.remoteInstances.page.sync.hint.magpie')}
                                    </Text>
                                  </View>
                                  <StatusBadge overwrite={insp().destinationMagpieExists} />
                                </Button>
                              </If>
                            </View>
                          </View>
                        </If>

                        {/* Counterpart delete warning (only when applicable) */}
                        <If when={counterpartDeletesCount() > 0}>
                          <View
                            style={{
                              paddingHorizontal: 10,
                              paddingVertical: 7,
                              borderRadius: 8,
                              backgroundColor: desktopColorWithAlpha(p().warning, p().dark ? 0.14 : 0.10),
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 7,
                            }}
                          >
                            <Icon name="error-warning" size={13} color={p().warning} />
                            <Text style={{ flex: 1, fontSize: 11.5, color: p().warning }}>
                              {t('settings.remoteInstances.page.sync.note.deletes', {
                                count: counterpartDeletesCount(),
                              })}
                            </Text>
                          </View>
                        </If>

                        {/* Single compact safety note */}
                        <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 6, paddingHorizontal: 2 }}>
                          <View style={{ paddingTop: 1.5, flexShrink: 0 }}>
                            <Icon name="information" size={12} color={p().mutedForeground} />
                          </View>
                          <Text style={{ flex: 1, fontSize: 11, lineHeight: 15.5, color: p().mutedForeground }}>
                            {t('settings.remoteInstances.page.sync.note.backup')}{' '}
                            {t('settings.remoteInstances.page.sync.note.excluded')}
                          </Text>
                        </View>
                      </View>
                    </If>
                  );
                }}
              </If>

              {/* Collapsible recent sync runs (shows latest status inline while collapsed) */}
              <If when={!st.loading() && st.runs().length > 0}>
                <View
                  style={{
                    borderRadius: 10,
                    borderWidth: 0.5,
                    borderColor: desktopGlassDividerColor(),
                    backgroundColor: desktopGlassInsetFill(),
                    overflow: 'hidden',
                  }}
                >
                  <Button
                    testID="desktop-config-sync-history-toggle"
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 8,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                    onPress={() => setSt('historyOpen', !st.historyOpen())}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      <Icon name="history" size={12.5} color={p().mutedForeground} />
                      <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().mutedForeground }}>
                        {t('settings.remoteInstances.page.sync.runs.title')} ({st.runs().length})
                      </Text>
                    </View>

                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 }}>
                      <If when={latestRun() !== null}>
                        <Icon
                          name={latestRun()!.status === 'success' ? 'check' : 'error-warning'}
                          size={11.5}
                          color={latestRun()!.status === 'success' ? p().success : p().error}
                        />
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: '500',
                            color: latestRun()!.status === 'success' ? p().success : p().error,
                          }}
                        >
                          {latestRun()!.status === 'success'
                            ? t('settings.remoteInstances.page.sync.runs.result.success')
                            : t('settings.remoteInstances.page.sync.runs.result.failure')}
                        </Text>
                        <Text style={{ fontSize: 10.5, fontFamily: 'monospace', color: p().mutedForeground }}>
                          {formatRunTimestamp(latestRun()!.endedAt || latestRun()!.startedAt)}
                        </Text>
                      </If>
                      <Icon
                        name={st.historyOpen() ? 'arrow-up-s' : 'arrow-down-s'}
                        size={13}
                        color={p().mutedForeground}
                      />
                    </View>
                  </Button>

                  <If when={st.historyOpen()}>
                    <Each of={st.runs().slice(0, 5)} key={r => r.id}>
                      {run => (
                        <View
                          style={{
                            paddingHorizontal: 12,
                            paddingVertical: 7,
                            borderTopWidth: 0.5,
                            borderTopColor: desktopGlassDividerColor(),
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                          }}
                        >
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
                            <Icon
                              name={run().status === 'success' ? 'check' : 'error-warning'}
                              size={11.5}
                              color={run().status === 'success' ? p().success : p().error}
                            />
                            <Text style={{ fontSize: 11.5, color: p().foreground }}>
                              {run().direction === 'push'
                                ? t('settings.remoteInstances.page.sync.direction.push')
                                : t('settings.remoteInstances.page.sync.direction.pull')}
                            </Text>
                            <Text
                              style={{
                                fontSize: 11,
                                color: run().status === 'success' ? p().success : p().error,
                              }}
                            >
                              {run().status === 'success'
                                ? t('settings.remoteInstances.page.sync.runs.result.success')
                                : t('settings.remoteInstances.page.sync.runs.result.failure')}
                            </Text>
                          </View>
                          <Text style={{ fontSize: 10.5, fontFamily: 'monospace', color: p().mutedForeground }}>
                            {formatRunTimestamp(run().endedAt || run().startedAt)}
                          </Text>
                        </View>
                      )}
                    </Each>
                  </If>
                </View>
              </If>
            </Scroll>

            {/* Footer actions (pinned, never clipped on AppKit) */}
            <View
              style={{
                paddingHorizontal: 18,
                paddingVertical: 12,
                borderTopWidth: 0.5,
                borderTopColor: desktopGlassDividerColor(),
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexShrink: 0,
              }}
            >
              <View style={{ flex: 1, minWidth: 0 }}>
                <If when={!st.loading() && st.inspection() !== null && !isInventoryEmpty(st.inspection()!.sourceInventory)}>
                  <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                    {t('sessions.sidebar.bulkActions.selectedCount', { count: selectedCount() })}
                  </Text>
                </If>
              </View>

              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                <Button
                  testID="desktop-config-sync-cancel"
                  disabled={st.applying()}
                  style={{
                    ...desktopButtonStyle('ghost', 'sm'),
                    opacity: st.applying() ? 0.45 : 1,
                  }}
                  hoverStyle={st.applying() ? undefined : desktopButtonHoverStyle('ghost')}
                  activeStyle={st.applying() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={props.onClose}
                >
                  <Text style={{ fontSize: 12, color: p().foreground }}>
                    {t('settings.remoteInstances.page.sync.actions.cancel')}
                  </Text>
                </Button>
                <Button
                  testID="desktop-config-sync-apply"
                  disabled={!canApply()}
                  style={{
                    ...desktopButtonStyle('solid', 'sm'),
                    opacity: canApply() ? 1 : 0.45,
                  }}
                  hoverStyle={canApply() ? desktopButtonHoverStyle('solid') : undefined}
                  activeStyle={canApply() ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
                  onPress={() => { void handleApply(); }}
                >
                  <If when={st.applying()}>
                    <DesktopSpinner name="refresh" size={12} color={p().foreground} spinning />
                  </If>
                  <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                    {st.applying()
                      ? t('settings.remoteInstances.page.sync.applying')
                      : t('settings.remoteInstances.page.sync.actions.syncNow')}
                  </Text>
                </Button>
              </View>
            </View>
          </View>
        );
      }}
    </DesktopModalOverlay>
  );
}
