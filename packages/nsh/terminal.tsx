import { cleanup, effect, host, lifecycle, signal, untracked, View, Text, type Accessor } from 'nsh';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { createStore } from './kit/store';
import { runtimeScopeFrom, sameRuntimeScope } from './runtime-scope';
import { createTerminalWorkspace, terminalKeySequence, type TerminalKey, type TerminalModifier, type TerminalScope, type TerminalSnapshot, type TerminalWorkspace } from './terminal-core';
import type { TerminalPalette } from './terminal-renderer';
import type { TerminalAction } from './terminal-actions';
import { createTerminalPresentation } from './terminal-presentation';
import { discoverTerminalAction, terminalAutoDiscoverID } from './terminal-discovery';

/** Async native metadata recovery is completed before a page is allowed to create a PTY. */
export async function createNativeTerminalWorkspace(input: TerminalScope, openPreview: (scope: TerminalScope, directory: string, url: string, mode: 'preview' | 'external') => Promise<void>) {
  const scope = runtimeScopeFrom(input);
  if (!scope) throw new Error('scope_required');
  const cap = await host.call('terminal.capabilities', { expectedHost: scope });
  if (cap && typeof cap === 'object' && 'nativeTerminal' in cap && cap.nativeTerminal === false) throw new Error('terminal_unavailable');
  if (!cap || typeof cap !== 'object' || !('scope' in cap) || cap.scope !== 'native-opaque' || !('wsVersion' in cap) || cap.wsVersion !== 2 || !('durableMetadata' in cap) || cap.durableMetadata !== true) throw new Error('terminal_unavailable');
  const catalog = await host.call('terminal.catalog.read', { expectedHost: scope }), snapshot = signal<TerminalSnapshot>({ directory: '', tabs: [], invalidated: false });
  const controller = createTerminalWorkspace({
    scope, catalog, call: (n, b) => host.call(n, b), subscribe: l => host.on('terminal.event', l), changed: v => snapshot.set(v),
    persist: async v => { if (await host.call('terminal.catalog.write', { expectedHost: scope, catalog: v }) !== true) throw new Error('catalog_write_failed'); },
    probePreview: async url => await host.call('terminal.probe', { expectedHost: scope, url }) === true,
    openPreview: (dir, url, mode) => openPreview(scope, dir, url, mode),
  });
  const discover = async (directory: string, actions: readonly TerminalAction[]) => {
    if (!('actionDiscovery' in cap) || cap.actionDiscovery !== true) throw new Error('action_discovery_unavailable');
    return discoverTerminalAction({
      directory, actions, name: t('projectActions.actions.autoDiscover'),
      read: async file => { const r = await host.call('terminal.discovery.file', { expectedHost: scope, directory, file }); if (r !== null && typeof r !== 'string') throw new Error('invalid_discovery_file'); return r; },
      freePort: async () => { const r = await host.call('terminal.discovery.port', { expectedHost: scope }); if (r !== null && typeof r !== 'number') throw new Error('invalid_discovery_port'); return r; },
    });
  };
  return { controller, snapshot, discover };
}

let nextSurface = 0;
const keys = [['esc', 'terminalView.quickKeys.escape'], ['tab', 'terminalView.quickKeys.tabAria'], ['arrow-up', 'terminalView.quickKeys.arrowUpAria'], ['arrow-left', 'terminalView.quickKeys.arrowLeftAria'], ['arrow-down', 'terminalView.quickKeys.arrowDownAria'], ['arrow-right', 'terminalView.quickKeys.arrowRightAria'], ['enter', 'terminalView.quickKeys.enterAria']] as const;

/** Native modal terminal surface. NO NSH WebView and NO generic main bridge.
 * Root captures a native RuntimeScope once. NativeTerminalPreview owns the one
 * fixed offline document, navigation gates and UIKit controls. */
export function NativeTerminalPage(props: {
  workspace: { controller: TerminalWorkspace; snapshot: Accessor<TerminalSnapshot>; discover: (directory: string, actions: readonly TerminalAction[]) => Promise<TerminalAction | null> };
  scope: TerminalScope; directory: string; active: boolean; palette: TerminalPalette; fontFamily: string; fontSize: number; actions?: readonly TerminalAction[]; onClose: () => void;
}) {
  const { controller, snapshot } = props.workspace, scope = runtimeScopeFrom(props.scope);
  if (!scope) throw new Error('scope_required');
  const owner = `terminal-surface-${scope.lease.slice(0, 8)}-${++nextSurface}`, presentation = createTerminalPresentation();
  const [ui, setUi] = createStore({ ready: false, failed: false, revision: 0, openingRevision: 0, modifier: null as TerminalModifier, actionError: undefined as string | undefined });
  let disposed = false, opened = false, operation = 0, lastChrome = '', surfaceOwner = owner, discovering = false, timer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
  const tab = () => snapshot().tabs.find(v => v.id === snapshot().activeId), current = () => !disposed && sameRuntimeScope(scope, props.scope) && !snapshot().invalidated;
  const call = (name: string, body: Record<string, unknown> = {}) => host.call(name, { owner: surfaceOwner, expectedHost: scope, ...body });
  const failSurface = () => { if (!disposed) { setUi('failed', true); controller.setActive(false); } };
  const finish = () => { operation++; opened = false; clearTimer(); setUi('ready', false); presentation.reset(); controller.setActive(false); void host.call('terminal.preview.finish', { owner: surfaceOwner }).catch(() => { if (!disposed) setUi('failed', true); }); };

  effect(() => {
    const active = props.active && lifecycle() === 'active', { directory, scope: actual, palette, fontFamily, fontSize } = props;
    ui.openingRevision();
    untracked(() => {
      if (!sameRuntimeScope(scope, actual)) controller.setActive(false, actual);
      if (!active || !current()) { finish(); return; }
      controller.setDirectory(directory);
      if (opened) return;
      controller.setActive(false);
      const token = ++operation; surfaceOwner = `${owner}-${token}`; const openingOwner = surfaceOwner; setUi('failed', false); lastChrome = ''; opened = true;
      void call('terminal.preview.open', { palette, fontFamily, fontSize, inputLabel: t('terminalView.viewport.inputAria') })
        .then(() => { if (disposed || operation !== token || !current()) void host.call('terminal.preview.finish', { owner: openingOwner }); })
        .catch(() => { if (!disposed && operation === token) { opened = false; failSurface(); } });
    });
  });
  effect(() => { const active = props.active && lifecycle() === 'active' && ui.ready() && !ui.failed(), actual = props.scope; untracked(() => controller.setActive(active, actual)); });
  effect(() => {
    const fontPreferences = { fontSize: props.fontSize, fontFamily: props.fontFamily };
    if (!props.active || lifecycle() !== 'active' || !ui.ready() || !opened || !current()) return;
    if (!Number.isFinite(fontPreferences.fontSize) || fontPreferences.fontSize < 9 || fontPreferences.fontSize > 52) { failSurface(); return; }
    void call('terminal.preview.render', { fontPreferences }).catch(failSurface);
  });

  const unsubscribe = host.on('terminal.preview.event', raw => {
    if (!raw || typeof raw !== 'object') return;
    const v = raw as Record<string, unknown>;
    let eventScope: TerminalScope | null; try { eventScope = runtimeScopeFrom(v.expectedHost); } catch { return; }
    if (v.owner !== surfaceOwner || !sameRuntimeScope(scope, eventScope) || !current()) return;
    if (v.type === 'closed') { const userClosed = opened; finish(); if (userClosed) props.onClose(); return; }
    if (v.type === 'ready') { presentation.reset(); setUi('ready', true); return; }
    if (v.type === 'ack') { if (presentation.acknowledge({ key: v.key, cursor: v.cursor, serial: v.serial })) { clearTimer(); setUi('revision', n => n + 1); } return; }
    if (v.type === 'error') { failSurface(); return; }
    if (!props.active || lifecycle() !== 'active') return;
    if (v.type === 'resize' && v.key === snapshot().activeId && typeof v.cols === 'number' && typeof v.rows === 'number') controller.resize({ cols: v.cols, rows: v.rows });
    else if (v.type === 'input' && typeof v.key === 'string' && typeof v.data === 'string' && Number.isSafeInteger(v.receipt)) {
      const { key, receipt } = v, capOwner = surfaceOwner, outcome = key === snapshot().activeId ? controller.inputOutcome(v.data, ui.modifier()) : Promise.resolve('rejected' as const);
      setUi('modifier', null);
      void outcome.then(status => {
        if (!current() || surfaceOwner !== capOwner) return;
        if (status === 'accepted' && ui.actionError()?.startsWith('input_')) setUi('actionError', undefined);
        return call('terminal.preview.render', { inputResult: { key, receipt, status } });
      }).catch(() => { if (current()) failSurface(); });
    } else if (v.type === 'inputRejected') setUi('actionError', ['input_unknown', 'input_too_large', 'input_backpressure'].includes(String(v.code)) ? String(v.code) : 'input_not_accepted');
    else if (v.type === 'select' && typeof v.id === 'string') controller.selectTab(v.id);
    else if (v.type === 'closeTab' && typeof v.id === 'string') void controller.closeTab(v.id);
    else if (v.type === 'newTab') controller.createTab();
    else if (v.type === 'retry') { if (ui.failed()) { finish(); setUi('openingRevision', n => n + 1); } else { controller.retry(); void controller.flushPersistence(); } }
    else if (v.type === 'restart') void controller.restart();
    else if (v.type === 'preview' && typeof v.id === 'string') void controller.openPreview(v.id);
    else if (v.type === 'action') {
      const action = props.actions?.find(a => a.id === v.id);
      if (action) controller.runAction(action);
      else if (v.id === terminalAutoDiscoverID && !discovering) {
        discovering = true; const directory = props.directory, capOwner = surfaceOwner; setUi('actionError', undefined);
        void props.workspace.discover(directory, props.actions ?? []).then(found => {
          if (!current() || !props.active || props.directory !== directory || surfaceOwner !== capOwner) return;
          if (found) controller.runAction(found); else setUi('actionError', 'no_dev_server');
        }).catch(() => { if (current()) setUi('actionError', 'action_discovery_failed'); }).finally(() => { discovering = false; });
      }
    } else if (v.type === 'stopAction' && typeof v.id === 'string') void controller.stopAction(v.id);
    else if (v.type === 'key' && typeof v.key === 'string') {
      if (v.key === 'ctrl' || v.key === 'cmd') setUi('modifier', prev => prev === v.key ? null : v.key as TerminalModifier);
      else if (keys.some(([k]) => k === v.key)) { void controller.input(terminalKeySequence(v.key as TerminalKey, ui.modifier())); setUi('modifier', null); }
    }
  });

  effect(() => {
    const state = snapshot(), value = tab(), live = props.active && lifecycle() === 'active' && ui.ready() && !ui.failed() && value?.phase === 'live'; ui.revision();
    if (!ui.ready() || !opened || !current()) return;
    const chrome = {
      activeKey: value?.id, live, modifier: ui.modifier(), tabs: state.tabs.map((item, i) => ({ id: item.id, label: item.label || `${t('layout.mainTab.terminal')} ${i + 1}` })),
      closeLabel: t('terminalView.tabs.closeTabTitle'), newLabel: t('terminalView.tabs.newTabTitle'), previewLabel: t('terminalView.preview.open'), hasPreview: !!value?.previewUrl, retryLabel: t('terminalView.actions.retry'),
      status: ui.failed() ? t('remoteDesktop.unsupported') : ui.actionError() ? t('terminalView.error.connectionFailed', { message: ui.actionError()! }) : value?.error ? t('terminalView.error.connectionFailed', { message: value.error }) : state.persistenceError ? t('terminalView.error.connectionFailed', { message: 'catalog_write_failed' }) : '',
      keys: [{ key: 'ctrl', label: t('terminalView.quickKeys.controlLabel') }, { key: 'cmd', label: '⌘' }, ...keys.map(([key, label]) => ({ key, label: t(label) }))],
      actions: [{ id: terminalAutoDiscoverID, name: t('projectActions.actions.autoDiscover') }, ...(props.actions ?? []).map(a => ({ id: a.id, name: a.name }))],
      activeAction: value?.actionStatus ? value.id : undefined, stopLabel: t('projectActions.actions.stopNamedAria', { name: value?.label ?? t('layout.mainTab.terminal') }),
      restartLabel: value?.phase === 'failed' || value?.phase === 'exited' ? t('terminalView.actions.hardRestart') : undefined,
    };
    const encoded = JSON.stringify(chrome), render = presentation.next(value?.id ?? '', value?.chunks ?? [], live);
    if (!render && encoded === lastChrome) return; lastChrome = encoded;
    void call('terminal.preview.render', { ...chrome, render: render ?? { type: 'render', key: value?.id ?? '', chunks: [], live, serial: 0 } }).catch(failSurface);
    if (render?.chunks.length) { clearTimer(); timer = setTimeout(failSurface, 10_000); }
  });

  cleanup(() => { disposed = true; unsubscribe(); finish(); });
  return <View testID="terminal-native-route" class="flex-1 bg-background">
    <If when={ui.failed()}><View class="p-4 gap-3"><Text class="text-destructive">{t('remoteDesktop.unsupported')}</Text>
      <Button class="rounded-xl bg-secondary px-3 py-2" onPress={() => { finish(); setUi('openingRevision', v => v + 1); }}><Text class="text-foreground">{t('terminalView.actions.retry')}</Text></Button>
      <Button onPress={props.onClose}><Text class="text-foreground">{t('header.actions.backAria')}</Text></Button>
    </View></If>
  </View>;
}
