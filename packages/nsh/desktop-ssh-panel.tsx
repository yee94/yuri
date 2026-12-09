import { cleanup, effect, Scroll, Text, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { createSwipeNotice } from './error-notice';
import { Icon } from './Icon';
import { effectiveLocale, t } from './i18n';
import { createActive, createStore } from './kit';
import { loadConnections } from './state';
import {
  DESKTOP_BTN_TRANSITION,
  DesktopSpinner,
} from './desktop-motion';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';
import {
  DEFAULT_SSH_PORT,
  DEFAULT_SSH_REMOTE_PORT,
  checkSshHostUpdate,
  connectSshHost,
  disconnectSshHost,
  discoverSshConfig,
  draftFromDiscoveryEntry,
  extractSshErrorCode,
  formatSshErrorMessage,
  formatSshTargetSummary,
  formatSshUpdateSummary,
  formatSshVersion,
  getSshLogs,
  isSshAuthErrorCode,
  isSshBackgroundUpdateBusy,
  isSshPhaseBusy,
  isSshPhaseConnected,
  listSshHosts,
  removeSshHost,
  retrySshHostUpdate,
  saveSshHost,
  sshPhaseLabel,
  subscribeSshStatus,
  upgradeSshHost,
  validateSshHostInput,
  type SshConfigDiscoveryEntry,
  type SshConnectionPhase,
  type SshHostConfig,
  type SshHostStatus,
  type SshValidationErrorCode,
} from './desktop-ssh-core';

export type DesktopSshPanelProps = {
  compact?: boolean;
  onConnected?: (payload: { connectionId: string; openInNewWindow?: boolean }) => void;
};

type FormDraftState = {
  id: string;
  label: string;
  host: string;
  user: string;
  port: string;
  remotePort: string;
  identityFile: string;
  proxyJump: string;
  sshConfigAlias: string;
  autoUpgrade: boolean;
};

function emptyFormDraft(): FormDraftState {
  return {
    id: '',
    label: '',
    host: '',
    user: '',
    port: String(DEFAULT_SSH_PORT),
    remotePort: String(DEFAULT_SSH_REMOTE_PORT),
    identityFile: '',
    proxyJump: '',
    sshConfigAlias: '',
    autoUpgrade: true,
  };
}

function formDraftFromHost(host: SshHostConfig): FormDraftState {
  return {
    id: host.id,
    label: host.label,
    host: host.host,
    user: host.user ?? '',
    port: String(host.port ?? DEFAULT_SSH_PORT),
    remotePort: String(host.remotePort ?? DEFAULT_SSH_REMOTE_PORT),
    identityFile: host.identityFile ?? '',
    proxyJump: host.proxyJump ?? '',
    sshConfigAlias: host.sshConfigAlias ?? '',
    autoUpgrade: host.autoUpgrade !== false,
  };
}

function isZh(): boolean {
  try {
    return effectiveLocale().toLowerCase().startsWith('zh');
  } catch {
    return false;
  }
}

function validationMessage(code: SshValidationErrorCode): string {
  const zh = isZh();
  switch (code) {
    case 'host_required':
      return zh ? '请输入主机地址或 SSH 配置别名。' : 'Host or SSH config alias is required.';
    case 'host_option_injection':
      return zh ? '主机名不能以 "-" 开头。' : 'Host must not start with "-".';
    case 'host_invalid':
      return zh ? '主机名不能包含空白或控制字符。' : 'Host must not contain whitespace or control characters.';
    case 'user_option_injection':
      return zh ? '用户名不能以 "-" 开头。' : 'User must not start with "-".';
    case 'user_invalid':
      return zh ? '用户名不能包含空白或控制字符。' : 'User must not contain whitespace or control characters.';
    case 'proxy_jump_option_injection':
      return zh ? 'ProxyJump 目标不能以 "-" 开头。' : 'ProxyJump targets must not start with "-".';
    case 'proxy_jump_invalid':
      return zh ? 'ProxyJump 格式无效。' : 'Invalid ProxyJump format.';
    case 'identity_file_invalid':
      return zh ? '私钥路径格式无效。' : 'Invalid IdentityFile path.';
    case 'port_invalid':
      return zh ? 'SSH 端口必须是 1 到 65535 的整数。' : 'SSH port must be between 1 and 65535.';
    case 'remote_port_invalid':
      return zh ? '远端端口必须是 1 到 65535 的整数。' : 'Remote port must be between 1 and 65535.';
    case 'ssh_relay_forbidden':
      return zh ? 'SSH 主机仅支持本地直连隧道，禁止使用中继。' : 'SSH hosts connect directly via local tunnel and cannot use relay.';
    default:
      return t('desktopHostSwitcher.error.failedToSave');
  }
}

function phaseDotColor(phase: SshConnectionPhase): string {
  const p = desktopPalette();
  switch (phase) {
    case 'connected':
      return p.success;
    case 'connecting':
    case 'bootstrapping':
    case 'tunneling':
    case 'probing':
      return p.warning;
    case 'error':
      return p.error;
    case 'disconnected':
    default:
      return p.mutedForeground;
  }
}

function localForwardDisplay(status: SshHostStatus | undefined): string {
  if (!status) return '';
  if (typeof status.localPort === 'number') {
    return `127.0.0.1:${status.localPort}`;
  }
  if (status.localUrl) {
    return status.localUrl.replace(/^https?:\/\//i, '');
  }
  return '';
}

function discoveryEntrySummary(entry: SshConfigDiscoveryEntry): string {
  const hostPart = entry.hostName || entry.alias;
  const userPrefix = entry.user ? `${entry.user}@` : '';
  const portSuffix = entry.port && entry.port !== DEFAULT_SSH_PORT ? `:${entry.port}` : '';
  return `${userPrefix}${hostPart}${portSuffix}`;
}

export function DesktopSshPanel(props: DesktopSshPanelProps) {
  const p = () => desktopPalette();
  const compact = () => Boolean(props.compact);
  const alive = createActive(undefined, false);

  const [state, setState] = createStore({
    hosts: [] as SshHostConfig[],
    statuses: {} as Record<string, SshHostStatus>,
    initialLoading: true,
    busyHostId: null as string | null,
    updateBusyHostId: null as string | null,
    notice: '' as string,
    noticeKind: 'info' as 'info' | 'error' | 'success',

    // Form state (create / edit)
    formOpen: false,
    formSaving: false,
    formError: '',
    draft: emptyFormDraft(),

    // ~/.ssh/config discovery state
    discoverOpen: false,
    discoverLoading: false,
    discoverEntries: [] as SshConfigDiscoveryEntry[],
    discoverLoaded: false,

    // Per-host transient one-time password input (never persisted)
    passwordHostId: null as string | null,
    oneTimePassword: '',

    // Per-host logs drawer
    logsHostId: null as string | null,
    logsLoading: false,
    logsLines: [] as string[],
  });

  const setNotice = (message: string, kind: 'info' | 'error' | 'success' = 'info') => {
    if (!alive()) return;
    setState({ notice: message, noticeKind: kind });
  };
  const noticeSwipe = createSwipeNotice({
    directions: ['right', 'left'],
    canStart: () => state.notice().length > 0,
    onDismiss: () => setState('notice', ''),
  });
  effect(() => {
    state.notice();
    noticeSwipe.reset();
    noticeSwipe.opacity.set(1);
    noticeSwipe.translateX.set(0);
    return noticeSwipe.stopMotion;
  });

  const clearOneTimePassword = () => {
    setState({ passwordHostId: null, oneTimePassword: '' });
  };

  const mergeStatus = (status: SshHostStatus) => {
    if (!alive()) return;
    setState('statuses', prev => ({ ...prev, [status.id]: status }));
  };

  async function refreshHosts() {
    try {
      const result = await listSshHosts();
      if (!alive()) return;
      setState({
        hosts: result.hosts,
        statuses: result.statuses,
        initialLoading: false,
      });
    } catch {
      // Loading failures remain silent per NSH error-handling policy.
      if (alive()) setState('initialLoading', false);
    }
  }

  async function loadDiscovery(force = false) {
    if (state.discoverLoading()) return;
    if (!force && state.discoverLoaded()) return;
    setState('discoverLoading', true);
    try {
      const entries = await discoverSshConfig();
      if (!alive()) return;
      setState({
        discoverEntries: entries,
        discoverLoaded: true,
        discoverLoading: false,
      });
    } catch {
      if (alive()) {
        setState({ discoverLoaded: true, discoverLoading: false });
      }
    }
  }

  async function refreshLogs(hostId: string) {
    setState({ logsHostId: hostId, logsLoading: true });
    try {
      const lines = await getSshLogs(hostId);
      if (!alive() || state.logsHostId() !== hostId) return;
      setState({ logsLines: lines, logsLoading: false });
    } catch {
      if (alive() && state.logsHostId() === hostId) {
        setState({ logsLines: [], logsLoading: false });
      }
    }
  }

  function openCreateForm(initial?: Partial<FormDraftState>) {
    clearOneTimePassword();
    setState({
      formOpen: true,
      formError: '',
      draft: { ...emptyFormDraft(), ...initial },
    });
  }

  function openEditForm(host: SshHostConfig) {
    clearOneTimePassword();
    setState({
      formOpen: true,
      formError: '',
      draft: formDraftFromHost(host),
    });
  }

  function applyDiscoveryEntry(entry: SshConfigDiscoveryEntry) {
    const prefilled = draftFromDiscoveryEntry(entry);
    openCreateForm({
      id: '',
      label: prefilled.label ?? entry.alias,
      host: prefilled.host,
      user: prefilled.user ?? '',
      port: String(prefilled.port ?? DEFAULT_SSH_PORT),
      remotePort: String(prefilled.remotePort ?? DEFAULT_SSH_REMOTE_PORT),
      identityFile: prefilled.identityFile ?? '',
      proxyJump: prefilled.proxyJump ?? '',
      sshConfigAlias: prefilled.sshConfigAlias ?? entry.alias,
      autoUpgrade: true,
    });
    setState('discoverOpen', false);
  }

  async function handleSaveForm() {
    if (state.formSaving()) return;
    const d = state.draft();
    const validation = validateSshHostInput({
      id: d.id || undefined,
      label: d.label,
      host: d.host,
      user: d.user,
      port: d.port,
      remotePort: d.remotePort,
      identityFile: d.identityFile,
      proxyJump: d.proxyJump,
      sshConfigAlias: d.sshConfigAlias || undefined,
      autoUpgrade: d.autoUpgrade,
    });
    if (!validation.ok) {
      setState('formError', validationMessage(validation.code));
      return;
    }

    setState({ formSaving: true, formError: '' });
    try {
      const saved = await saveSshHost(validation.value);
      if (!alive()) return;
      setState({
        hosts: saved.hosts,
        formOpen: false,
        formSaving: false,
        formError: '',
        draft: emptyFormDraft(),
      });
      setNotice(t('settings.remoteInstances.page.toast.instanceSaved'), 'success');
    } catch {
      if (alive()) {
        setState({
          formSaving: false,
          formError: t('desktopHostSwitcher.error.failedToSave'),
        });
      }
    }
  }

  async function handleConnect(host: SshHostConfig, openInNewWindow: boolean) {
    if (state.busyHostId()) return;
    const password =
      state.passwordHostId() === host.id && state.oneTimePassword().length > 0
        ? state.oneTimePassword()
        : undefined;
    // Clear one-time password from UI state immediately upon dispatch.
    if (state.passwordHostId() === host.id) {
      clearOneTimePassword();
    }

    setState({ busyHostId: host.id, notice: '' });
    try {
      const result = await connectSshHost(host.id, {
        password,
        select: !openInNewWindow,
      });
      if (!alive()) return;
      mergeStatus(result.status);
      void loadConnections().catch(() => {});
      if (result.connectionId && isSshPhaseConnected(result.status.phase)) {
        props.onConnected?.({
          connectionId: result.connectionId,
          openInNewWindow,
        });
        setNotice(
          t('desktopHostSwitcher.toast.sshConnected', { host: host.label || host.host }),
          'success',
        );
      } else if (result.status.phase === 'error') {
        const errCode = result.status.error ?? '';
        if (isSshAuthErrorCode(errCode)) {
          setState({ passwordHostId: host.id, oneTimePassword: '' });
        }
        setNotice(formatSshErrorMessage(errCode), 'error');
      }
    } catch (err) {
      if (!alive()) return;
      const errCode = extractSshErrorCode(err);
      if (isSshAuthErrorCode(errCode)) {
        setState({ passwordHostId: host.id, oneTimePassword: '' });
      }
      setNotice(formatSshErrorMessage(errCode), 'error');
    } finally {
      if (alive()) setState('busyHostId', null);
    }
  }

  async function handleDisconnect(host: SshHostConfig) {
    if (state.busyHostId()) return;
    setState({ busyHostId: host.id, notice: '' });
    try {
      const result = await disconnectSshHost(host.id);
      if (!alive()) return;
      mergeStatus(result.status);
      void loadConnections().catch(() => {});
    } catch {
      setNotice(t('settings.remoteInstances.sidebar.toast.disconnectFailed'), 'error');
    } finally {
      if (alive()) setState('busyHostId', null);
    }
  }

  async function handleRemove(host: SshHostConfig) {
    if (state.busyHostId()) return;
    const confirm = await showNativeConfirm({
      title: t('settings.remoteInstances.page.confirm.removeInstance'),
      description: `${host.label} (${formatSshTargetSummary(host)})`,
      actions: [
        { id: 'cancel', label: t('desktopHostSwitcher.actions.cancel'), role: 'cancel' },
        { id: 'remove', label: t('desktopHostSwitcher.actions.delete'), role: 'destructive' },
      ],
    });
    if (confirm.action !== 'remove' || !alive()) return;

    setState({ busyHostId: host.id, notice: '' });
    try {
      const result = await removeSshHost(host.id);
      if (!alive()) return;
      setState('hosts', result.hosts);
      setState('statuses', prev => {
        const next = { ...prev };
        delete next[host.id];
        return next;
      });
      if (state.logsHostId() === host.id) {
        setState({ logsHostId: null, logsLines: [] });
      }
      if (state.passwordHostId() === host.id) {
        clearOneTimePassword();
      }
      if (state.formOpen() && state.draft().id === host.id) {
        setState({ formOpen: false, draft: emptyFormDraft() });
      }
      void loadConnections().catch(() => {});
    } catch {
      setNotice(t('settings.remoteInstances.sidebar.toast.removeFailed'), 'error');
    } finally {
      if (alive()) setState('busyHostId', null);
    }
  }

  async function handleCheckUpdate(host: SshHostConfig) {
    if (state.updateBusyHostId()) return;
    setState({ updateBusyHostId: host.id, notice: '' });
    try {
      const result = await checkSshHostUpdate(host.id);
      if (!alive()) return;
      if (result.status) {
        mergeStatus(result.status);
      } else {
        const prev = state.statuses()[host.id];
        if (prev) {
          mergeStatus({
            ...prev,
            ...(result.remoteVersion ? { remoteVersion: result.remoteVersion } : {}),
            ...(result.targetVersion ? { targetVersion: result.targetVersion } : {}),
            updateAvailable: result.updateAvailable,
            updatedAt: Date.now(),
          });
        }
      }
      if (!result.updateAvailable && result.supported) {
        setNotice(
          isZh() ? '远端 Yuri 已是最新版本' : 'Remote Yuri is up to date',
          'info',
        );
      }
    } catch {
      setNotice(
        isZh() ? '检查远端版本失败' : 'Failed to check remote version',
        'error',
      );
    } finally {
      if (alive()) setState('updateBusyHostId', null);
    }
  }

  async function handleUpgrade(host: SshHostConfig, targetVersion?: string) {
    if (state.updateBusyHostId()) return;
    setState({ updateBusyHostId: host.id, notice: '' });
    try {
      const result = await upgradeSshHost(host.id, targetVersion ? { targetVersion } : {});
      if (!alive()) return;
      mergeStatus(result.status);
    } catch {
      setNotice(
        isZh() ? '触发远端升级失败' : 'Failed to start remote upgrade',
        'error',
      );
    } finally {
      if (alive()) setState('updateBusyHostId', null);
    }
  }

  async function handleRetryUpdate(host: SshHostConfig) {
    if (state.updateBusyHostId()) return;
    setState({ updateBusyHostId: host.id, notice: '' });
    try {
      const result = await retrySshHostUpdate(host.id);
      if (!alive()) return;
      mergeStatus(result.status);
    } catch {
      setNotice(
        isZh() ? '重试远端升级失败' : 'Failed to retry remote upgrade',
        'error',
      );
    } finally {
      if (alive()) setState('updateBusyHostId', null);
    }
  }

  const unsubscribe = subscribeSshStatus(status => {
    mergeStatus(status);
  });
  cleanup(() => {
    unsubscribe();
    setState('oneTimePassword', '');
  });

  void refreshHosts();

  const updateDraftField = <K extends keyof FormDraftState>(key: K, value: FormDraftState[K]) => {
    setState({
      formError: '',
      draft: { ...state.draft(), [key]: value },
    });
  };

  const inputBoxStyle = () => ({
    height: compact() ? 30 : 32,
    borderRadius: 8,
    borderWidth: 0.5,
    borderColor: desktopGlassDividerColor(),
    backgroundColor: desktopGlassInsetFill(),
    paddingHorizontal: 10,
    justifyContent: 'center' as const,
  });

  const controlSize = (): 'sm' | 'md' => (compact() ? 'sm' : 'md');

  return (
    <View
      testID="desktop-ssh-panel"
      style={{
        width: '100%',
        gap: compact() ? 10 : 14,
      }}
    >
      {/* Header row with direct-tunnel security badge and actions */}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          flexWrap: 'wrap',
        }}
      >
        <View style={{ gap: 3, flexShrink: 1, minWidth: 160 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Text style={{ fontSize: compact() ? 14 : 15, fontWeight: '600', color: p().foreground }}>
              {t('desktopHostSwitcher.actions.remoteSsh')}
            </Text>
            <View
              testID="desktop-ssh-direct-badge"
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 999,
                backgroundColor: desktopColorWithAlpha(p().success, p().dark ? 0.14 : 0.10),
              }}
            >
              <Icon name="shield-check" size={11} color={p().success} />
              <Text style={{ fontSize: 10.5, fontWeight: '500', color: p().success }}>
                {isZh() ? 'SSH 直连隧道 · 不经中继' : 'SSH Direct Tunnel · No Relay'}
              </Text>
            </View>
          </View>
          <If when={!compact()}>
            <Text style={{ fontSize: 12, color: p().mutedForeground }}>
              {isZh()
                ? '通过本地 127.0.0.1 端口转发直连远端 Yuri 服务，不经过任何中继节点。'
                : 'Connects directly to remote Yuri via local 127.0.0.1 SSH port forwarding without relay.'}
            </Text>
          </If>
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Button
            testID="desktop-ssh-discover-toggle"
            style={desktopButtonStyle(state.discoverOpen() ? 'solid' : 'secondary', controlSize())}
            hoverStyle={desktopButtonHoverStyle(state.discoverOpen() ? 'solid' : 'secondary')}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => {
              const nextOpen = !state.discoverOpen();
              setState('discoverOpen', nextOpen);
              if (nextOpen) void loadDiscovery(false);
            }}
          >
            <Icon name="download" size={13} color={p().mutedForeground} />
            <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
              {t('settings.remoteInstances.page.import.hostsFromSshConfig')}
            </Text>
          </Button>

          <Button
            testID="desktop-ssh-add-button"
            style={desktopButtonStyle('solid', controlSize())}
            hoverStyle={desktopButtonHoverStyle('solid')}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => openCreateForm()}
          >
            <Icon name="add" size={13} color={p().foreground} />
            <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
              {t('settings.remoteInstances.sidebar.actions.addSshInstance')}
            </Text>
          </Button>
        </View>
      </View>

      {/* Inline feedback notice for explicit user actions */}
      <If when={state.notice().length > 0}>
        <View style={{ overflow: 'hidden' }}>
          <View
            {...noticeSwipe.panHandlers}
            onWheel={noticeSwipe.onWheel}
            style={noticeSwipe.style}
          >
            <View
              testID="desktop-ssh-notice"
              style={{
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderRadius: 8,
                borderWidth: 0.5,
                borderColor: desktopGlassDividerColor(),
                backgroundColor: desktopGlassInsetFill(),
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <Icon
                name={
                  state.noticeKind() === 'error'
                    ? 'error-warning'
                    : state.noticeKind() === 'success'
                      ? 'check'
                      : 'shield-check'
                }
                size={13}
                color={
                  state.noticeKind() === 'error'
                    ? p().error
                    : state.noticeKind() === 'success'
                      ? p().success
                      : p().info
                }
              />
              <Text style={{ flex: 1, fontSize: 12, color: p().foreground }}>
                {state.notice()}
              </Text>
            </View>
          </View>
        </View>
      </If>

      {/* Expandable ~/.ssh/config discovery list */}
      <If when={state.discoverOpen()}>
        <View
          testID="desktop-ssh-discovery-panel"
          style={{
            borderRadius: 10,
            borderWidth: 0.5,
            borderColor: desktopGlassDividerColor(),
            backgroundColor: desktopGlassInsetFill(),
            overflow: 'hidden',
          }}
        >
          <View
            style={{
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderBottomWidth: 0.5,
              borderBottomColor: desktopGlassDividerColor(),
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Text style={{ fontSize: 12, fontWeight: '600', color: p().foreground }}>
                ~/.ssh/config
              </Text>
              <If when={state.discoverLoading()}>
                <DesktopSpinner
                  name="refresh"
                  size={12}
                  color={p().mutedForeground}
                  spinning
                />
              </If>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Button
                testID="desktop-ssh-discovery-refresh"
                accessibilityLabel={t('desktopHostSwitcher.actions.refresh')}
                disabled={state.discoverLoading()}
                style={{
                  ...desktopIconButtonStyle('ghost', 'sm'),
                  opacity: state.discoverLoading() ? 0.45 : 1,
                }}
                hoverStyle={state.discoverLoading() ? undefined : desktopIconButtonHoverStyle('ghost')}
                activeStyle={state.discoverLoading() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => { void loadDiscovery(true); }}
              >
                <Icon name="refresh" size={12} color={p().mutedForeground} />
              </Button>
              <Button
                accessibilityLabel={t('dialog.common.actions.close')}
                style={desktopIconButtonStyle('ghost', 'sm')}
                hoverStyle={desktopIconButtonHoverStyle('ghost')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => setState('discoverOpen', false)}
              >
                <Icon name="close" size={12} color={p().mutedForeground} />
              </Button>
            </View>
          </View>

          <If
            when={state.discoverEntries().length > 0}
            else={() => (
              <If when={!state.discoverLoading()}>
                <View style={{ paddingHorizontal: 12, paddingVertical: 12 }}>
                  <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                    {t('settings.remoteInstances.page.import.noneFound')}
                  </Text>
                </View>
              </If>
            )}
          >
            <Scroll style={{ maxHeight: compact() ? 160 : 210 }}>
              <Each of={state.discoverEntries()} key={entry => entry.alias}>
                {(entry, idx) => (
                  <Button
                    testID={`desktop-ssh-discovery-item-${entry().alias}`}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 8,
                      borderTopWidth: idx() > 0 ? 0.5 : 0,
                      borderTopColor: desktopGlassDividerColor(),
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                    onPress={() => applyDiscoveryEntry(entry())}
                  >
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                        {entry().alias}
                      </Text>
                      <Text style={{ fontSize: 11, fontFamily: 'monospace', color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                        {discoveryEntrySummary(entry())}
                        {entry().proxyJump ? ` · ProxyJump ${entry().proxyJump}` : ''}
                      </Text>
                    </View>
                    <Text style={{ fontSize: 11, fontWeight: '500', color: p().primary }}>
                      {t('settings.remoteInstances.page.import.action')}
                    </Text>
                  </Button>
                )}
              </Each>
            </Scroll>
          </If>
        </View>
      </If>

      {/* Create / Edit SSH Host form */}
      <If when={state.formOpen()}>
        <View
          testID="desktop-ssh-form"
          style={{
            borderRadius: 12,
            borderWidth: 0.5,
            borderColor: desktopGlassDividerColor(),
            backgroundColor: desktopGlassInsetFill(),
            padding: compact() ? 12 : 14,
            gap: 10,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground }}>
              {state.draft().id
                ? t('desktopHostSwitcher.edit.title')
                : t('settings.remoteInstances.sidebar.newSshInstanceName')}
            </Text>
            <Button
              accessibilityLabel={t('dialog.common.actions.close')}
              style={desktopIconButtonStyle('ghost', 'sm')}
              hoverStyle={desktopIconButtonHoverStyle('ghost')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={() => setState({ formOpen: false, formError: '' })}
            >
              <Icon name="close" size={13} color={p().mutedForeground} />
            </Button>
          </View>

          <View style={{ flexDirection: 'row', gap: 10 }}>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>
                {t('desktopHostSwitcher.field.labelOptionalPlaceholder')}
              </Text>
              <View style={inputBoxStyle()}>
                <Input
                  testID="desktop-ssh-input-label"
                  value={state.draft().label}
                  onChange={e => updateDraftField('label', e.value)}
                  placeholder="prod-server"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={{ fontSize: 12.5, color: p().foreground }}
                />
              </View>
            </View>

            <View style={{ flex: 1.4, gap: 4 }}>
              <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>
                Host *
              </Text>
              <View style={inputBoxStyle()}>
                <Input
                  testID="desktop-ssh-input-host"
                  value={state.draft().host}
                  onChange={e => updateDraftField('host', e.value)}
                  placeholder="10.0.0.12 or ~/.ssh/config alias"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={{ fontSize: 12.5, fontFamily: 'monospace', color: p().foreground }}
                />
              </View>
            </View>
          </View>

          <View style={{ flexDirection: 'row', gap: 10 }}>
            <View style={{ flex: 1.2, gap: 4 }}>
              <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>
                User
              </Text>
              <View style={inputBoxStyle()}>
                <Input
                  testID="desktop-ssh-input-user"
                  value={state.draft().user}
                  onChange={e => updateDraftField('user', e.value)}
                  placeholder="ubuntu"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={{ fontSize: 12.5, fontFamily: 'monospace', color: p().foreground }}
                />
              </View>
            </View>

            <View style={{ flex: 0.7, gap: 4 }}>
              <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>
                Port
              </Text>
              <View style={inputBoxStyle()}>
                <Input
                  testID="desktop-ssh-input-port"
                  value={state.draft().port}
                  onChange={e => updateDraftField('port', e.value)}
                  placeholder={String(DEFAULT_SSH_PORT)}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={{ fontSize: 12.5, fontFamily: 'monospace', color: p().foreground }}
                />
              </View>
            </View>

            <View style={{ flex: 0.9, gap: 4 }}>
              <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>
                {t('settings.remoteInstances.page.field.preferredRemotePort')}
              </Text>
              <View style={inputBoxStyle()}>
                <Input
                  testID="desktop-ssh-input-remote-port"
                  value={state.draft().remotePort}
                  onChange={e => updateDraftField('remotePort', e.value)}
                  placeholder={String(DEFAULT_SSH_REMOTE_PORT)}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={{ fontSize: 12.5, fontFamily: 'monospace', color: p().foreground }}
                />
              </View>
            </View>
          </View>

          <View style={{ flexDirection: 'row', gap: 10 }}>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>
                IdentityFile
              </Text>
              <View style={inputBoxStyle()}>
                <Input
                  testID="desktop-ssh-input-identity-file"
                  value={state.draft().identityFile}
                  onChange={e => updateDraftField('identityFile', e.value)}
                  placeholder="~/.ssh/id_ed25519"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={{ fontSize: 12.5, fontFamily: 'monospace', color: p().foreground }}
                />
              </View>
            </View>

            <View style={{ flex: 1, gap: 4 }}>
              <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>
                ProxyJump
              </Text>
              <View style={inputBoxStyle()}>
                <Input
                  testID="desktop-ssh-input-proxy-jump"
                  value={state.draft().proxyJump}
                  onChange={e => updateDraftField('proxyJump', e.value)}
                  placeholder="bastion.internal"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={{ fontSize: 12.5, fontFamily: 'monospace', color: p().foreground }}
                />
              </View>
            </View>
          </View>

          {/* Auto-upgrade toggle (default enabled) */}
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              paddingTop: 4,
              borderTopWidth: 0.5,
              borderTopColor: desktopGlassDividerColor(),
            }}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {isZh() ? '连接时自动检查并升级远端版本' : 'Auto-check and upgrade remote Yuri on connect'}
              </Text>
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                {isZh()
                  ? '后台检查远端 Yuri 版本并平滑升级，不中断当前隧道连接。'
                  : 'Checks and upgrades the remote Yuri service in the background without blocking this tunnel.'}
              </Text>
            </View>
            <Button
              testID="desktop-ssh-toggle-auto-upgrade"
              role="switch"
              accessibilityLabel={
                isZh() ? '连接时自动检查并升级远端版本' : 'Auto-check and upgrade remote Yuri on connect'
              }
              accessibilityState={{ checked: state.draft().autoUpgrade }}
              style={{
                width: 36,
                height: 20,
                borderRadius: 999,
                paddingHorizontal: 2,
                justifyContent: 'center',
                alignItems: state.draft().autoUpgrade ? 'flex-end' : 'flex-start',
                backgroundColor: state.draft().autoUpgrade ? p().primary : desktopGlassActiveFill(),
                ...DESKTOP_BTN_TRANSITION,
              }}
              onPress={() => updateDraftField('autoUpgrade', !state.draft().autoUpgrade)}
            >
              <View
                style={{
                  width: 16,
                  height: 16,
                  borderRadius: 999,
                  backgroundColor: p().elevated,
                }}
              />
            </Button>
          </View>

          <If when={state.formError().length > 0}>
            <Text testID="desktop-ssh-form-error" style={{ fontSize: 11.5, color: p().error }}>
              {state.formError()}
            </Text>
          </If>

          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 8, paddingTop: 2 }}>
            <Button
              testID="desktop-ssh-form-cancel"
              disabled={state.formSaving()}
              style={{
                ...desktopButtonStyle('secondary', controlSize()),
                opacity: state.formSaving() ? 0.45 : 1,
              }}
              hoverStyle={state.formSaving() ? undefined : desktopButtonHoverStyle('secondary')}
              activeStyle={state.formSaving() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={() => setState({ formOpen: false, formError: '' })}
            >
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {t('desktopHostSwitcher.actions.cancel')}
              </Text>
            </Button>
            <Button
              testID="desktop-ssh-form-save"
              disabled={state.formSaving()}
              style={{
                ...desktopButtonStyle('solid', controlSize()),
                opacity: state.formSaving() ? 0.45 : 1,
              }}
              hoverStyle={state.formSaving() ? undefined : desktopButtonHoverStyle('solid')}
              activeStyle={state.formSaving() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={() => { void handleSaveForm(); }}
            >
              <If when={state.formSaving()}>
                <DesktopSpinner name="refresh" size={12} color={p().foreground} spinning />
              </If>
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {t('desktopHostSwitcher.actions.save')}
              </Text>
            </Button>
          </View>
        </View>
      </If>

      {/* Saved SSH host list */}
      <View
        testID="desktop-ssh-host-list"
        style={{
          borderRadius: 12,
          borderWidth: 0.5,
          borderColor: desktopGlassDividerColor(),
          backgroundColor: desktopGlassInsetFill(),
          overflow: 'hidden',
        }}
      >
        <If
          when={state.hosts().length > 0}
          else={() => (
            <View
              style={{
                paddingHorizontal: 16,
                paddingVertical: compact() ? 16 : 22,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
              }}
            >
              <If
                when={state.initialLoading()}
                else={() => (
                  <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                    {t('settings.remoteInstances.sidebar.empty')}
                  </Text>
                )}
              >
                <DesktopSpinner name="refresh" size={14} color={p().mutedForeground} spinning />
              </If>
            </View>
          )}
        >
          <Each of={state.hosts()} key={item => item.id}>
            {(host, idx) => {
              const status = () => state.statuses()[host().id];
              const phase = (): SshConnectionPhase => status()?.phase ?? 'disconnected';
              const connected = () => isSshPhaseConnected(phase());
              const phaseBusy = () => isSshPhaseBusy(phase());
              const actionBusy = () => state.busyHostId() === host().id || phaseBusy();
              const updateBusy = () =>
                state.updateBusyHostId() === host().id ||
                isSshBackgroundUpdateBusy(status()?.backgroundUpdate);
              const localForward = () => localForwardDisplay(status());
              const remoteVersionTag = () => formatSshVersion(status()?.remoteVersion);
              const updateSummary = () => formatSshUpdateSummary(status());
              const bgUpdate = () => status()?.backgroundUpdate;
              const showUpdateBar = () =>
                connected() &&
                (Boolean(bgUpdate()) ||
                  Boolean(status()?.updateAvailable) ||
                  Boolean(updateSummary() && bgUpdate()?.state !== undefined));
              const connectionId = () => status()?.connectionId ?? `ssh:${host().id}`;
              const passwordOpen = () => state.passwordHostId() === host().id;
              const logsOpen = () => state.logsHostId() === host().id;

              return (
                <View
                  testID={`desktop-ssh-host-card-${host().id}`}
                  style={{
                    paddingHorizontal: compact() ? 12 : 14,
                    paddingVertical: compact() ? 10 : 12,
                    borderTopWidth: idx() > 0 ? 0.5 : 0,
                    borderTopColor: desktopGlassDividerColor(),
                    gap: 8,
                  }}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 11 }}>
                    {/* Leading icon + phase indicator dot */}
                    <View
                      style={{
                        width: compact() ? 30 : 32,
                        height: compact() ? 30 : 32,
                        borderRadius: 8,
                        backgroundColor: connected() ? desktopGlassActiveFill() : desktopGlassInsetFill(),
                        alignItems: 'center',
                        justifyContent: 'center',
                        position: 'relative',
                      }}
                    >
                      <Icon
                        name="connection-ssh"
                        size={16}
                        color={connected() ? p().foreground : p().mutedForeground}
                      />
                      <View
                        style={{
                          position: 'absolute',
                          right: -1,
                          bottom: -1,
                          width: 8,
                          height: 8,
                          borderRadius: 999,
                          backgroundColor: phaseDotColor(phase()),
                          borderWidth: 1.5,
                          borderColor: p().background,
                        }}
                      />
                    </View>

                    {/* Host title, target summary, phase & version metadata */}
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <Text
                          style={{
                            fontSize: compact() ? 12.5 : 13,
                            fontWeight: '500',
                            color: p().foreground,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {host().label}
                        </Text>

                        <View
                          style={{
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 4,
                            paddingHorizontal: 6,
                            paddingVertical: 1,
                            borderRadius: 5,
                            backgroundColor: desktopColorWithAlpha(
                              phaseDotColor(phase()),
                              p().dark ? 0.16 : 0.12,
                            ),
                          }}
                        >
                          <If when={phaseBusy()}>
                            <DesktopSpinner name="refresh" size={10} color={phaseDotColor(phase())} spinning />
                          </If>
                          <Text style={{ fontSize: 10, fontWeight: '500', color: phaseDotColor(phase()) }}>
                            {sshPhaseLabel(phase())}
                          </Text>
                        </View>

                        <If when={connected() && remoteVersionTag().length > 0}>
                          <View
                            testID={`desktop-ssh-version-${host().id}`}
                            style={{
                              paddingHorizontal: 6,
                              paddingVertical: 1,
                              borderRadius: 5,
                              backgroundColor: desktopGlassActiveFill(),
                            }}
                          >
                            <Text style={{ fontSize: 10, fontFamily: 'monospace', color: p().foreground }}>
                              {remoteVersionTag()}
                            </Text>
                          </View>
                        </If>
                      </View>

                      <Text
                        style={{
                          fontSize: 11,
                          fontFamily: 'monospace',
                          color: p().mutedForeground,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {formatSshTargetSummary(host())}
                      </Text>

                      <If when={connected() && localForward().length > 0}>
                        <Text
                          testID={`desktop-ssh-local-forward-${host().id}`}
                          style={{
                            fontSize: 11,
                            fontFamily: 'monospace',
                            color: p().success,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {t('settings.remoteInstances.page.status.currentLocalUrl')} {localForward()}
                        </Text>
                      </If>

                      <If when={phase() === 'error' && Boolean(status()?.error)}>
                        <Text
                          style={{
                            fontSize: 11,
                            color: p().error,
                            numberOfLines: 2,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {formatSshErrorMessage(status()?.error)}
                        </Text>
                      </If>
                    </View>

                    {/* Host action buttons */}
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                      <If
                        when={connected()}
                        else={() => (
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                            <Button
                              testID={`desktop-ssh-connect-${host().id}`}
                              disabled={actionBusy()}
                              style={{
                                ...desktopButtonStyle('solid', 'sm'),
                                opacity: actionBusy() ? 0.45 : 1,
                              }}
                              hoverStyle={actionBusy() ? undefined : desktopButtonHoverStyle('solid')}
                              activeStyle={actionBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                              onPress={() => { void handleConnect(host(), false); }}
                            >
                              <If when={actionBusy()}>
                                <DesktopSpinner name="refresh" size={11} color={p().foreground} spinning />
                              </If>
                              <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                                {t('desktopHostSwitcher.actions.connect')}
                              </Text>
                            </Button>

                            <Button
                              testID={`desktop-ssh-connect-window-${host().id}`}
                              accessibilityLabel={t('desktopHostSwitcher.actions.openInNewWindowAria')}
                              disabled={actionBusy()}
                              style={{
                                ...(compact()
                                  ? desktopIconButtonStyle('secondary', 'sm')
                                  : desktopButtonStyle('secondary', 'sm')),
                                opacity: actionBusy() ? 0.45 : 1,
                              }}
                              hoverStyle={
                                actionBusy()
                                  ? undefined
                                  : compact()
                                    ? desktopIconButtonHoverStyle('secondary')
                                    : desktopButtonHoverStyle('secondary')
                              }
                              activeStyle={actionBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                              onPress={() => { void handleConnect(host(), true); }}
                            >
                              <Icon name="window" size={12} color={p().mutedForeground} />
                              <If when={!compact()}>
                                <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                                  {t('desktopHostSwitcher.actions.openInNewWindow')}
                                </Text>
                              </If>
                            </Button>

                            <Button
                              testID={`desktop-ssh-password-toggle-${host().id}`}
                              accessibilityLabel={t('settings.remoteInstances.page.field.uiPasswordOptional')}
                              disabled={actionBusy()}
                              style={{
                                ...desktopIconButtonStyle(passwordOpen() ? 'solid' : 'ghost', controlSize()),
                                opacity: actionBusy() ? 0.45 : 1,
                              }}
                              hoverStyle={
                                actionBusy()
                                  ? undefined
                                  : desktopIconButtonHoverStyle(passwordOpen() ? 'solid' : 'ghost')
                              }
                              activeStyle={actionBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                              onPress={() => {
                                if (passwordOpen()) {
                                  clearOneTimePassword();
                                } else {
                                  setState({ passwordHostId: host().id, oneTimePassword: '' });
                                }
                              }}
                            >
                              <Icon
                                name="lock"
                                size={13}
                                color={passwordOpen() ? p().foreground : p().mutedForeground}
                              />
                            </Button>
                          </View>
                        )}
                      >
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                          <Button
                            testID={`desktop-ssh-open-${host().id}`}
                            style={desktopButtonStyle('solid', 'sm')}
                            hoverStyle={desktopButtonHoverStyle('solid')}
                            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                            onPress={() =>
                              props.onConnected?.({
                                connectionId: connectionId(),
                                openInNewWindow: false,
                              })
                            }
                          >
                            <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                              {t('settings.remoteInstances.page.actions.open')}
                            </Text>
                          </Button>

                          <Button
                            testID={`desktop-ssh-open-window-${host().id}`}
                            accessibilityLabel={t('desktopHostSwitcher.actions.openInNewWindowAria')}
                            style={desktopIconButtonStyle('ghost', controlSize())}
                            hoverStyle={desktopIconButtonHoverStyle('ghost')}
                            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                            onPress={() =>
                              props.onConnected?.({
                                connectionId: connectionId(),
                                openInNewWindow: true,
                              })
                            }
                          >
                            <Icon name="window" size={13} color={p().mutedForeground} />
                          </Button>

                          <Button
                            testID={`desktop-ssh-check-update-${host().id}`}
                            accessibilityLabel={isZh() ? '检查更新' : 'Check for updates'}
                            disabled={updateBusy()}
                            style={{
                              ...(compact()
                                ? desktopIconButtonStyle('secondary', 'sm')
                                : desktopButtonStyle('secondary', 'sm')),
                              opacity: updateBusy() ? 0.45 : 1,
                            }}
                            hoverStyle={
                              updateBusy()
                                ? undefined
                                : compact()
                                  ? desktopIconButtonHoverStyle('secondary')
                                  : desktopButtonHoverStyle('secondary')
                            }
                            activeStyle={updateBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                            onPress={() => { void handleCheckUpdate(host()); }}
                          >
                            <If
                              when={updateBusy()}
                              else={() => <Icon name="refresh" size={12} color={p().mutedForeground} />}
                            >
                              <DesktopSpinner name="refresh" size={12} color={p().mutedForeground} spinning />
                            </If>
                            <If when={!compact()}>
                              <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                                {isZh() ? '检查更新' : 'Check update'}
                              </Text>
                            </If>
                          </Button>

                          <Button
                            testID={`desktop-ssh-disconnect-${host().id}`}
                            disabled={actionBusy()}
                            style={{
                              ...desktopButtonStyle('secondary', 'sm'),
                              opacity: actionBusy() ? 0.45 : 1,
                            }}
                            hoverStyle={actionBusy() ? undefined : desktopButtonHoverStyle('secondary')}
                            activeStyle={actionBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                            onPress={() => { void handleDisconnect(host()); }}
                          >
                            <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                              {t('settings.remoteInstances.sidebar.actions.disconnect')}
                            </Text>
                          </Button>
                        </View>
                      </If>

                      <Button
                        testID={`desktop-ssh-edit-${host().id}`}
                        accessibilityLabel={t('desktopHostSwitcher.actions.edit')}
                        disabled={actionBusy()}
                        style={{
                          ...desktopIconButtonStyle('ghost', controlSize()),
                          opacity: actionBusy() ? 0.45 : 1,
                        }}
                        hoverStyle={actionBusy() ? undefined : desktopIconButtonHoverStyle('ghost')}
                        activeStyle={actionBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                        onPress={() => openEditForm(host())}
                      >
                        <Icon name="pencil" size={13} color={p().mutedForeground} />
                      </Button>

                      <Button
                        testID={`desktop-ssh-logs-${host().id}`}
                        accessibilityLabel={t('settings.remoteInstances.page.actions.logs')}
                        style={desktopIconButtonStyle(logsOpen() ? 'solid' : 'ghost', controlSize())}
                        hoverStyle={desktopIconButtonHoverStyle(logsOpen() ? 'solid' : 'ghost')}
                        activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                        onPress={() => {
                          if (logsOpen()) {
                            setState({ logsHostId: null, logsLines: [] });
                          } else {
                            void refreshLogs(host().id);
                          }
                        }}
                      >
                        <Icon
                          name="terminal-window"
                          size={13}
                          color={logsOpen() ? p().foreground : p().mutedForeground}
                        />
                      </Button>

                      <Button
                        testID={`desktop-ssh-remove-${host().id}`}
                        accessibilityLabel={t('desktopHostSwitcher.actions.delete')}
                        disabled={actionBusy()}
                        style={{
                          ...desktopIconButtonStyle('ghost', controlSize()),
                          opacity: actionBusy() ? 0.45 : 1,
                        }}
                        hoverStyle={actionBusy() ? undefined : desktopButtonHoverStyle('destructive')}
                        activeStyle={actionBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                        onPress={() => { void handleRemove(host()); }}
                      >
                        <Icon name="delete-bin" size={13} color={p().error} />
                      </Button>
                    </View>
                  </View>

                  {/* Remote version & auto-upgrade status bar */}
                  <If when={showUpdateBar()}>
                    <View
                      testID={`desktop-ssh-update-bar-${host().id}`}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 7,
                        borderRadius: 8,
                        borderWidth: 0.5,
                        borderColor: desktopGlassDividerColor(),
                        backgroundColor: desktopGlassInsetFill(),
                        gap: 6,
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
                          <If when={isSshBackgroundUpdateBusy(bgUpdate())}>
                            <DesktopSpinner name="refresh" size={12} color={p().primary} spinning />
                          </If>
                          <If when={bgUpdate()?.state === 'succeeded'}>
                            <Icon name="check" size={12} color={p().success} />
                          </If>
                          <If when={bgUpdate()?.state === 'failed'}>
                            <Icon name="error-warning" size={12} color={p().error} />
                          </If>
                          <Text
                            style={{
                              flex: 1,
                              fontSize: 11.5,
                              color: bgUpdate()?.state === 'failed' ? p().error : p().foreground,
                              numberOfLines: 2,
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {updateSummary()}
                          </Text>
                        </View>

                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <If when={bgUpdate()?.state === 'failed'}>
                            <Button
                              testID={`desktop-ssh-retry-update-${host().id}`}
                              disabled={updateBusy()}
                              style={{
                                ...desktopButtonStyle('solid', 'sm'),
                                opacity: updateBusy() ? 0.45 : 1,
                              }}
                              hoverStyle={updateBusy() ? undefined : desktopButtonHoverStyle('solid')}
                              activeStyle={updateBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                              onPress={() => { void handleRetryUpdate(host()); }}
                            >
                              <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                                {isZh() ? '重试升级' : 'Retry upgrade'}
                              </Text>
                            </Button>
                          </If>

                          <If
                            when={
                              Boolean(status()?.updateAvailable) &&
                              !isSshBackgroundUpdateBusy(bgUpdate()) &&
                              bgUpdate()?.state !== 'failed'
                            }
                          >
                            <Button
                              testID={`desktop-ssh-upgrade-now-${host().id}`}
                              disabled={updateBusy()}
                              style={{
                                ...desktopButtonStyle('solid', 'sm'),
                                opacity: updateBusy() ? 0.45 : 1,
                              }}
                              hoverStyle={updateBusy() ? undefined : desktopButtonHoverStyle('solid')}
                              activeStyle={updateBusy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                              onPress={() => { void handleUpgrade(host(), status()?.targetVersion); }}
                            >
                              <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                                {isZh() ? '立即升级' : 'Upgrade now'}
                              </Text>
                            </Button>
                          </If>
                        </View>
                      </View>

                      <If
                        when={
                          bgUpdate()?.state === 'running' &&
                          typeof bgUpdate()?.progress === 'number'
                        }
                      >
                        <View
                          style={{
                            height: 3,
                            borderRadius: 999,
                            backgroundColor: desktopGlassDividerColor(),
                            overflow: 'hidden',
                          }}
                        >
                          <View
                            style={{
                              height: 3,
                              width: `${Math.round(Math.max(0, Math.min(100, bgUpdate()?.progress ?? 0)))}%`,
                              borderRadius: 999,
                              backgroundColor: p().primary,
                            }}
                          />
                        </View>
                      </If>
                    </View>
                  </If>

                  {/* Transient one-time password input (never stored) */}
                  <If when={!connected() && passwordOpen()}>
                    <View
                      testID={`desktop-ssh-password-row-${host().id}`}
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 8,
                        paddingTop: 4,
                      }}
                    >
                      <View style={{ ...inputBoxStyle(), flex: 1 }}>
                        <Input
                          testID={`desktop-ssh-password-input-${host().id}`}
                          value={state.oneTimePassword()}
                          onChange={e => setState('oneTimePassword', e.value)}
                          onSubmit={() => { void handleConnect(host(), false); }}
                          placeholder={t('settings.remoteInstances.page.field.uiPasswordPlaceholder')}
                          masked
                          autoComplete="off"
                          autoCapitalize="none"
                          autoCorrect={false}
                          style={{ fontSize: 12, color: p().foreground }}
                        />
                      </View>
                      <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
                        {isZh() ? '仅本次连接使用，绝不保存' : 'One-time only, never saved'}
                      </Text>
                    </View>
                  </If>

                  {/* Collapsible sanitized SSH logs drawer */}
                  <If when={logsOpen()}>
                    <View
                      testID={`desktop-ssh-logs-drawer-${host().id}`}
                      style={{
                        borderRadius: 8,
                        borderWidth: 0.5,
                        borderColor: desktopGlassDividerColor(),
                        backgroundColor: desktopColorWithAlpha(p().background, p().dark ? 0.65 : 0.72),
                        overflow: 'hidden',
                      }}
                    >
                      <View
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderBottomWidth: 0.5,
                          borderBottomColor: desktopGlassDividerColor(),
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                        }}
                      >
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                          <Text style={{ fontSize: 11.5, fontWeight: '600', color: p().foreground }}>
                            {t('settings.remoteInstances.page.logsDialog.title')}
                          </Text>
                          <If when={state.logsLoading()}>
                            <DesktopSpinner name="refresh" size={11} color={p().mutedForeground} spinning />
                          </If>
                        </View>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                          <Button
                            testID={`desktop-ssh-logs-refresh-${host().id}`}
                            accessibilityLabel={t('desktopHostSwitcher.actions.refresh')}
                            disabled={state.logsLoading()}
                            style={{
                              ...desktopIconButtonStyle('ghost', 'sm'),
                              opacity: state.logsLoading() ? 0.45 : 1,
                            }}
                            hoverStyle={state.logsLoading() ? undefined : desktopIconButtonHoverStyle('ghost')}
                            activeStyle={state.logsLoading() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                            onPress={() => { void refreshLogs(host().id); }}
                          >
                            <Icon name="refresh" size={11} color={p().mutedForeground} />
                          </Button>
                          <Button
                            accessibilityLabel={t('dialog.common.actions.close')}
                            style={desktopIconButtonStyle('ghost', 'sm')}
                            hoverStyle={desktopIconButtonHoverStyle('ghost')}
                            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                            onPress={() => setState({ logsHostId: null, logsLines: [] })}
                          >
                            <Icon name="close" size={11} color={p().mutedForeground} />
                          </Button>
                        </View>
                      </View>

                      <Scroll
                        style={{ maxHeight: compact() ? 140 : 190 }}
                        contentStyle={{ paddingHorizontal: 10, paddingVertical: 8, gap: 3 }}
                      >
                        <If
                          when={state.logsLines().length > 0}
                          else={() => (
                            <If when={!state.logsLoading()}>
                              <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                                {t('settings.remoteInstances.page.logsDialog.empty')}
                              </Text>
                            </If>
                          )}
                        >
                          <Each of={state.logsLines()} key={(line, i) => `${i}:${line.slice(0, 24)}`}>
                            {line => (
                              <Text
                                style={{
                                  fontSize: 11,
                                  lineHeight: 16,
                                  fontFamily: 'monospace',
                                  color: p().mutedForeground,
                                }}
                              >
                                {line()}
                              </Text>
                            )}
                          </Each>
                        </If>
                      </Scroll>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </If>
      </View>
    </View>
  );
}
