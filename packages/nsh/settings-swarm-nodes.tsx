import { cleanup, computed, effect, untracked, View } from 'nsh';
import { t } from './i18n';
import { parseSshCommand } from './desktop-ssh-core';
import { native } from './runtime';
import type { SwarmDevice } from './settings-swarm-core';
import { createStore, SettingsActionRow, SettingsInputRow, SettingsRow, SettingsValue, type SettingsOperation } from './settings-controls';

type Node = { deviceId: string; instanceId: string; state?: string; currentVersion?: string; version?: string };
const id = (n: Node) => JSON.stringify([n.deviceId, n.instanceId]);
const path = '/api/yuri/swarm/nodes';

export function DeployNode(props: { operation: SettingsOperation | null; owner: string; joined: () => void }) {
  const [form, set] = createStore({ open: false, host: '', busy: false, failed: false });
  async function deploy() {
    const op = props.operation;
    if (!op?.current() || op.scope?.hostID !== 'local' || form.busy()) return;
    const raw = form.host().trim();
    const dest = parseSshCommand(/^ssh\s/.test(raw) ? raw : `ssh ${raw}`);
    if (!dest.ok) { set({ failed: true }); return; }
    const owner = props.owner;
    set({ busy: true, failed: false });
    try {
      await native('desktop.ssh.deploy', { ...dest.value, owner }, { timeout: 0 });
      if (op.current() && props.owner === owner) props.joined();
    } catch {
      if (op.current()) set({ failed: true });
    } finally {
      if (op.current()) set({ busy: false });
    }
  }
  return (
    <View>
      <SettingsActionRow separated testID="swarm-add-ssh" disabled={form.busy()} label={t('settings.swarm.nodes.add')} onPress={() => set({ open: !form.open(), failed: false })} />
      <If when={form.open()}>
        <SettingsInputRow separated label="SSH" description={t('settings.swarm.nodes.hint')} placeholder="user@host" value={form.host()} disabled={form.busy()} onChange={host => set({ host, failed: false })} />
        <SettingsActionRow separated testID="swarm-deploy" label={form.busy() ? t('common.loading') : t('settings.swarm.nodes.deploy')} disabled={form.busy() || !form.host().trim()} onPress={() => { void deploy(); }} />
        <If when={form.failed()}><SettingsRow separated><SettingsValue>{t('settings.swarm.toast.actionFailed')}</SettingsValue></SettingsRow></If>
      </If>
    </View>
  );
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
