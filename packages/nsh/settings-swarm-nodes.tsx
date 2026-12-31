import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from 'nsh';
import { Button, Popover } from 'nsh/base';
import { Icon } from './Icon';
import { desktopGlassHoverFill, desktopGlassPopoverStyle, desktopIconButtonStyle } from './desktop-theme';
import { SyncDialog } from './settings-swarm-intro';
import { t } from './i18n';
import { parseSshCommand, type ParsedSshCommand } from './desktop-ssh-core';
import { native } from './runtime';
import type { SwarmDevice } from './settings-swarm-core';
import { createStore, SettingsActionButton, SettingsInputRow, SettingsTextInput, settingsPalette, settingsType, type SettingsOperation } from './settings-controls';

type Node = { deviceId: string; instanceId: string; state?: string; currentVersion?: string; version?: string };
const id = (n: Node) => JSON.stringify([n.deviceId, n.instanceId]);
const path = '/api/yuri/swarm/nodes';

type Deployment = { operation: SettingsOperation | null; owner: string; joined: () => void };
type SavedHost = ParsedSshCommand & { label?: string; remotePort?: number };
type Catalog = { hosts: SavedHost[]; partial: boolean };

export function AddDeviceMenu(props: Deployment & { disabled: boolean; invite: () => void }) {
  const menu = signal(false);
  const dialog = signal(false);
  const p = () => settingsPalette();
  return <View>
    <Popover open={menu() && !props.disabled} placement="bottom" align="end" offset={5} closeOnEscape closeOnPressOutside
      onOpenChange={e => menu.set(!props.disabled && e.open)}
      popupStyle={{ ...desktopGlassPopoverStyle(14), width: 228, padding: 6 }}
      trigger={<View role="button" testID="swarm-device-add" accessibilityLabel={t('settings.swarm.login.invite')}
        style={{ ...desktopIconButtonStyle('glass', 'md', { active: menu() }), opacity: props.disabled ? .4 : 1 }}>
        <Icon name="add" size={18} color={p().label} />
      </View>}>
      <View>
        {(['invite', 'add'] as const).map(key => <Button testID={key === 'invite' ? 'settings-swarm-invite-create' : 'swarm-add-ssh'}
          class="flex-row items-center gap-2 rounded-lg px-3 py-2" disabled={props.disabled} hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
          onPress={() => { menu.set(false); if (key === 'invite') props.invite(); else dialog.set(true); }}>
          <Icon name={key === 'invite' ? 'devices-connected' : 'terminal-box'} size={16} color={p().secondaryLabel} />
          <Text class="flex-1" style={{ ...settingsType('label'), color: p().label }}>{t(`settings.swarm.nodes.${key}`)}</Text>
        </Button>)}
      </View>
    </Popover>
    <If when={dialog()}><DeployNode operation={props.operation} owner={props.owner} disabled={props.disabled}
      close={() => dialog.set(false)} joined={() => { dialog.set(false); props.joined(); }} /></If>
  </View>;
}

function DeployNode(props: Deployment & { disabled: boolean; close: () => void }) {
  const owner = props.owner;
  const [form, set] = createStore({ advanced: false, host: '', busy: false, failed: false, selected: -1 });
  const catalog = signal<Catalog | null>(null);
  const fields = ['user', 'port', 'identityFile', 'proxyJump'] as const;
  const overrides = signal<Partial<Record<typeof fields[number], string>>>({});
  const p = () => settingsPalette();
  let alive = true;
  cleanup(() => { alive = false; });
  void native<Catalog>('desktop.ssh.saved').then(result => {
    if (alive) catalog.set(result);
  }).catch(() => { if (alive) catalog.set({ hosts: [], partial: true }); });
  const source = computed((): SavedHost | undefined => {
    if (form.selected() >= 0) return catalog()?.hosts[form.selected()];
    const parsed = parseSshCommand(form.host());
    return parsed.ok ? parsed.value : undefined;
  });
  const value = (key: typeof fields[number]) => overrides()[key] ?? String(source()?.[key] ?? '');
  const destination = computed(() => {
    const host = source()?.host;
    if (!host || !/^[a-zA-Z0-9._:=%-]+$/.test(host)) return;
    const port = value('port').trim();
    const user = value('user').trim();
    const identityFile = value('identityFile').trim();
    const proxyJump = value('proxyJump').trim();
    if (port && (!/^\d+$/.test(port) || +port < 1 || +port > 65535)) return;
    if (/^-|\s/.test(user) || /^-/.test(identityFile) || (proxyJump && proxyJump.split(',').some(h => !h || /^-|\s/.test(h)))) return;
    return { host, port: port ? +port : undefined, user: user || undefined, identityFile: identityFile || undefined,
      proxyJump: proxyJump || undefined, remotePort: source()?.remotePort };
  });
  async function deploy() {
    const op = props.operation;
    const dest = destination();
    if (!dest || props.disabled || !owner || props.owner !== owner || !op?.current() || op.scope?.hostID !== 'local' || form.busy()) return;
    set({ busy: true, failed: false });
    try {
      await native('desktop.ssh.deploy', { ...dest, owner }, { timeout: 0 });
      if (alive && op.current() && props.owner === owner) props.joined();
    } catch {
      if (alive && op.current()) set({ failed: true });
    } finally {
      if (alive) set({ busy: false });
    }
  }
  const note = () => ({ ...settingsType('helper'), color: p().secondaryLabel });
  return <SyncDialog testID="swarm-ssh-dialog" title={t('settings.swarm.nodes.add')} closeTestID="swarm-ssh-close" close={form.busy() ? undefined : props.close}
    footer={<View class="flex-row justify-end"><SettingsActionButton desktopPrimary testID="swarm-deploy" spinning={form.busy()} label={t('settings.swarm.nodes.deploy')}
      disabled={props.disabled || form.busy() || !destination()} onPress={() => { void deploy(); }} /></View>}>
    <SettingsTextInput testID="swarm-ssh-host" fullWidth bordered inputStyle={{ textAlign: 'left', height: 36 }}
      accessibilityLabel={t('settings.remoteInstances.page.field.sshCommand')} placeholder="ssh user@host" autoCapitalize="none" autoCorrect={false}
      disabled={form.busy()} value={form.host()} onChange={host => { if (form.selected() >= 0) overrides.set({}); set({ host, selected: -1, failed: false }); }} />
    <View style={{ gap: 6 }}>
      <Text style={note()}>{t('settings.swarm.nodes.saved')}</Text>
      <If when={!catalog()}><Text style={note()}>{t('common.loading')}</Text></If>
      <If when={catalog()?.partial}><Text style={note()}>{t('settings.swarm.nodes.partial')}</Text></If>
      <If when={!!catalog() && !catalog()?.partial && !catalog()?.hosts.length}><Text style={note()}>{t('settings.remoteInstances.page.import.noneFound')}</Text></If>
      <Scroll style={{ maxHeight: 138 }} keyboardShouldPersistTaps="always">
        <Each of={catalog()?.hosts ?? []}>{(item, index) => <Button testID={`swarm-ssh-saved-${index()}`} disabled={form.busy()}
          class="flex-row items-center gap-2 rounded-lg px-2 py-2" hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
          style={{ backgroundColor: form.selected() === index() ? p().inset : 'transparent' }}
          onPress={() => { overrides.set({}); set({ host: item().host, selected: index(), failed: false }); }}>
          <Icon name="computer" size={16} color={p().secondaryLabel} />
          <Text class="flex-1" style={{ ...settingsType('label'), color: p().label, numberOfLines: 1 }}>{item().label || item().host}</Text>
          <If when={!!item().label || !!item().user || !!item().port}><Text style={{ ...note(), maxWidth: '58%', numberOfLines: 1 }}>{`${item().user ? item().user + '@' : ''}${item().host}${item().port ? ':' + item().port : ''}`}</Text></If>
          <If when={form.selected() === index()}><Icon name="check" size={14} color={p().label} /></If>
        </Button>}</Each>
      </Scroll>
    </View>
    <View>
      <Button testID="swarm-ssh-advanced" class="flex-row items-center gap-1" accessibilityState={{ expanded: form.advanced() }} onPress={() => set({ advanced: !form.advanced() })}>
        <Icon name={form.advanced() ? 'arrow-down-s' : 'arrow-right-s'} size={15} color={p().label} />
        <Text style={{ ...settingsType('label'), color: p().label }}>{t('settings.swarm.nodes.advanced')}</Text>
      </Button>
      <If when={form.advanced()}>{fields.map(key => <SettingsInputRow testID={`swarm-ssh-${key}`} label={t(`settings.swarm.nodes.${key}`)} bordered
        disabled={form.busy()} value={value(key)} onChange={v => { overrides.set({ ...overrides(), [key]: v }); set({ failed: false }); }} />)}</If>
    </View>
    <Text style={note()}>{t('settings.swarm.nodes.hint')}</Text>
    <If when={form.failed() || (!!form.host().trim() && !destination())}><Text style={{ ...note(), color: p().badgeDot }}>{t(form.failed() ? 'settings.swarm.toast.actionFailed' : 'settings.swarm.nodes.invalid')}</Text></If>
  </SyncDialog>;
}

export function createSwarmUpdates(options: {
  operation: () => SettingsOperation | null;
  owner: () => string | undefined;
  devices: () => readonly SwarmDevice[];
  active: () => boolean;
}) {
  const [ui, set] = createStore({ nodes: [] as Node[], updating: false, checking: false });
  const online = computed(() => new Set(options.devices().filter(d => d.online && d.approvalState === 'approved').map(d => d.deviceId)));
  const roster = computed(() => JSON.stringify([...online()].sort()));
  const available = computed(() => ui.nodes().filter(n => n.state === 'available' && online().has(n.deviceId)));
  let generation = 0;
  let lastOperation: SettingsOperation | null = null;
  let lastOwner: string | undefined;
  let lastRoster = '';
  let refreshPending = false;
  cleanup(() => { generation++; });

  async function refresh() {
    const op = options.operation();
    if (!options.active() || !options.owner() || !op?.current()) return;
    if (ui.updating() || ui.checking()) { refreshPending = true; return; }
    if (!online().size) { set({ nodes: [] }); return; }
    const epoch = generation;
    const current = () => generation === epoch && op.current();
    set({ checking: true });
    try {
      const list = await op.request(path) as { nodes: Node[] };
      if (!current()) return;
      const targets = list.nodes.filter(n => online().has(n.deviceId));
      if (!targets.length) { set({ nodes: [] }); return; }
      const checked = await op.request(`${path}/check`, 'POST', { targets }) as { nodes: Node[] };
      if (current()) set({ nodes: checked.nodes });
    } catch {
      // A background check failure must not erase the last confirmed versions.
    } finally {
      if (epoch === generation) {
        set({ checking: false });
        if (refreshPending) { refreshPending = false; void refresh(); }
      }
    }
  }

  async function update() {
    const op = options.operation();
    if (!op?.current() || ui.updating() || ui.checking()) return;
    const epoch = generation;
    const current = () => generation === epoch && op.current();
    const targets = available();
    set({ updating: true });
    try {
      for (const target of targets) {
        if (!current()) return;
        if (!online().has(target.deviceId)) continue;
        const report = (result: Node) => set({ nodes: ui.nodes().map(n => id(n) === id(target) ? result : n) });
        report({ ...target, state: 'updating' });
        try {
          await rollNode(op, target, current, report);
        } catch {
          if (current()) report({ ...target, state: 'unknown' });
        }
      }
    } finally {
      if (epoch === generation) {
        set({ updating: false });
        if (refreshPending) { refreshPending = false; void refresh(); }
      }
    }
  }

  effect(() => {
    const op = options.operation();
    const owner = options.owner();
    if (op !== lastOperation || owner !== lastOwner) {
      lastOperation = op;
      lastOwner = owner;
      generation++;
      refreshPending = false;
      lastRoster = '';
      set({ nodes: [], updating: false, checking: false });
    }
    const next = op && owner && options.active() ? roster() : '';
    if (next === lastRoster) return;
    lastRoster = next;
    if (next) untracked(() => { void refresh(); });
  });
  return {
    refresh, update, updating: ui.updating, checking: ui.checking,
    visible: () => ui.updating() || available().length > 0,
    status(deviceId: string) {
      if (!online().has(deviceId)) return undefined;
      const nodes = ui.nodes().filter(n => n.deviceId === deviceId);
      if (nodes.some(n => n.state === 'accepted' || n.state === 'updating')) return 'settings.swarm.nodes.updating';
      if (nodes.some(n => n.state === 'available')) return 'settings.swarm.nodes.available';
      if (nodes.some(n => n.state === 'unknown')) return 'settings.swarm.traffic.status.unknown';
      if (nodes.some(n => n.state === 'failed' && n.version)) return 'settings.swarm.traffic.status.failed';
      return undefined;
    },
  };
}

async function rollNode(op: SettingsOperation, target: Node, current: () => boolean, report: (node: Node) => void) {
  for (let step = 0; current(); step++) {
    const response = await op.request(`${path}/${step ? 'check' : 'update'}`, 'POST', { targets: [target] }) as { nodes: Node[] };
    if (!current()) return;
    const result = response.nodes[0];
    if (!result || id(result) !== id(target)) throw new Error('unexpected_node');
    if (step && result.state === 'current' && target.version && result.currentVersion !== target.version) throw new Error('restart_unconfirmed');
    report(result);
    if (!['accepted','updating','unknown'].includes(result.state ?? '') && !(step && result.state === 'offline')) return;
    if (step >= 90) throw new Error('restart_unconfirmed');
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}
