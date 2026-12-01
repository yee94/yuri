import { cleanup, colorScheme, computed, effect, host, platform, signal, Text, token, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import { Icon } from './Icon';
import { nativeAppearance } from './appearance';
import { androidFloatingSurface } from './glass-surface';
import { t } from './i18n';
import { nameOf, record, runtimeEventFrom, text } from './model';
import { createPageOperations } from './page-operations';
import { configuredProjectIcon, projectHomeControl, projectHomeDensityGeometry, projectHomeDivider, projectHomeGeometry, projectHomeSurface } from './projects-presentation';
import { createRemoteProjectCatalog, type RemoteProjectEntry, type RemoteProjectSessionTarget } from './projects-remote-catalog';
import { bindRemoteRequest } from './runtime';
import { formatRelativeShort } from '../ui/src/lib/time-format-core';

const dimensions = computed(() => projectHomeDensityGeometry(nativeAppearance.current()?.padding, platform.os));
const muted = () => String(token('muted-foreground'));
const dark = () => colorScheme() === 'dark';
const rowPress = () => ({ backgroundColor: projectHomeDivider(token('foreground'), dark(), 'press') });

export function createRemoteProjectsList(active: () => boolean) {
  const operations = createPageOperations(active);
  const revision = signal(0);
  let sequence = 0;
  const catalog = createRemoteProjectCatalog(() => revision.set(++sequence));
  const entries = computed(() => { revision(); return operations.displayCurrent() ? catalog.entries() : []; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = host.on('runtime.event', payload => {
    const event = runtimeEventFrom(payload);
    if (event?.key !== 'global') return;
    const remoteEvent = text(record(event.body.payload).type);
    if (!['reconnected', 'yuri:event-stream-ready', 'yuri:host-status', 'yuri:projects-changed', 'yuri:project-order-changed'].includes(event.type)
      && !(event.type === 'yuri:host-event' && /^(session\.(created|updated|deleted|renamed|moved)|yuri:session-index-changed|yuri:project.*)$/.test(remoteEvent))) return;
    catalog.invalidate();
    if (!operations.current() || timer) return;
    timer = setTimeout(() => { timer = undefined; void catalog.refresh(false); }, 150);
  });
  effect(() => {
    const operation = operations.operation();
    const scope = operation?.scope;
    untracked(() => {
      if (timer) { clearTimeout(timer); timer = undefined; }
      catalog.bind(operation && scope ? {
        cacheKey: JSON.stringify([scope.hostID, scope.lease, operation.generation]),
        current: operation.current,
        readCatalog: () => operation.request('/api/hosts'),
        readPage: (target, path) => bindRemoteRequest(scope, target)(path),
      } : undefined);
    });
  });
  cleanup(() => { stop(); if (timer) clearTimeout(timer); catalog.bind(undefined); });
  return { entries, refresh: catalog.refresh,
    ready() { revision(); return !operations.operation()?.scope || catalog.ready(); },
    state(key: string) { revision(); return catalog.projectState(key); }, more: catalog.more, open: catalog.open };
}

type RemoteList = ReturnType<typeof createRemoteProjectsList>;

export function RemoteProjectsList(props: { list: RemoteList; onOpenRemoteSession: (target: RemoteProjectSessionTarget) => void }) {
  return <Each of={props.list.entries()} key={entry => entry.key}>{entry => <RemoteProjectCard entry={entry()} list={props.list} onOpenRemoteSession={props.onOpenRemoteSession} />}</Each>;
}

function RemoteProjectCard(props: { entry: RemoteProjectEntry; list: RemoteList; onOpenRemoteSession: (target: RemoteProjectSessionTarget) => void }) {
  const expanded = signal(true), visible = signal(3);
  const project = () => props.entry.project;
  const state = computed(() => props.list.state(props.entry.key));
  const label = () => project().label || nameOf(project().path.replace(/\\/g, '/'));
  const status = () => {
    const remoteState = project().remoteState;
    if (remoteState === 'remote-removed') return t('remoteProjects.remote-removed');
    if (remoteState === 'host-unavailable') return t('remoteProjects.host-unavailable');
    const host = props.entry.host;
    if (!host || host.available === false || (host.state === 'connected' && !props.entry.target)) return t('remoteProjects.host-unavailable');
    if (host.state === 'connected' && !state().online) return t('remoteProjects.unknown');
    return t(`remoteProjects.state.${host.state}`);
  };
  const hostLabel = () => props.entry.host?.name ?? project().hostId;
  const count = () => {
    const snapshot = state(), count = snapshot.rows.length;
    if (!snapshot.complete && count === 0) return '';
    return (count === 1 ? t('mobile.sessions.project.sessionsSingle') : t('mobile.sessions.project.sessionsPlural', { count })) + (snapshot.complete ? '' : '+');
  };
  const footer = () => [hostLabel(), status(), count()].filter(Boolean).join(' · ');
  function toggle() { expanded.set(!expanded()); }
  const android = platform.os === 'android';
  return <View testID={`projects-remote-card-${project().id}`} style={android ? { ...androidFloatingSurface(), borderRadius: projectHomeGeometry.radius } : projectHomeSurface(token('card'), dark())}>
    <View accessible role="button" testID={`projects-remote-toggle-${project().id}`} class="min-w-0 flex-row items-center"
      accessibilityLabel={`${label()}, ${footer()}`} accessibilityState={{ expanded: expanded() }} onPress={toggle}
      accessibilityActions={[{ name: 'activate' }]} onAccessibilityAction={event => { if (event.actionName === 'activate') toggle(); }}
      activeStyle={rowPress()} style={{ minHeight: dimensions().headerHeight, padding: dimensions().headerInset, gap: dimensions().headerGap, borderRadius: projectHomeGeometry.radius }}>
      <View class="rounded-full shrink-0 items-center justify-center" style={{ ...(android ? androidFloatingSurface(token('secondary')) : projectHomeControl(dark())), width: dimensions().icon, height: dimensions().icon }}>
        <Icon name={configuredProjectIcon(project().icon ?? undefined) ?? ((project().paths?.length ?? 0) > 1 ? 'folders' : 'code-box')} size={dimensions().glyph} color={muted()} />
      </View>
      <View class="min-w-0 flex-1 gap-1">
        <Text class="font-semibold text-foreground" style={{ ...projectHomeGeometry.title, numberOfLines: 1 }}>{label()}</Text>
        <View class="min-w-0 flex-row items-center gap-1">
          <Icon name="computer" size={12} color={muted()} />
          <Text class="min-w-0 shrink text-muted-foreground" style={{ ...projectHomeGeometry.meta, numberOfLines: 1 }}>{footer()}</Text>
        </View>
      </View>
      <View style={{ transform: [{ rotate: expanded() ? '0deg' : '-90deg' }] }}><Icon name="arrow-down-s" size={projectHomeGeometry.chevron} color={muted()} /></View>
      <If when={state().loading && state().rows.length === 0}>
        <View class="absolute right-12 top-3" accessible={false} accessibilityElementsHidden><Text class="text-xs text-muted-foreground">{t('common.loading')}</Text></View>
      </If>
    </View>
    <If when={expanded() && (state().rows.length > 0 || (state().online && (state().complete || state().hasMore)))}>
      <View style={{ paddingHorizontal: dimensions().groupsInset, paddingBottom: dimensions().groupsBottom }}>
        <View style={{ borderWidth: 1, borderColor: projectHomeDivider(token('foreground'), dark()), borderRadius: dimensions().groupRadius, overflow: 'hidden' }}>
          <Each of={state().rows.slice(0, visible())} key={row => row.id}>{(row, index) => {
            const title = () => row().title || t('sessions.sidebar.session.untitled');
            const open = () => {
              const target = props.list.open(props.entry.key, row());
              if (target) { Haptics.impact('light'); props.onOpenRemoteSession(target); }
            };
            return <Button testID={`projects-remote-session-${project().id}-${row().id}`} class="flex-row items-center" disabled={!state().online}
              accessibilityLabel={title()} activeStyle={rowPress()} onPress={open}
              style={{ minHeight: dimensions().rowHeight, paddingHorizontal: dimensions().headerInset,
                borderTopWidth: index() > 0 ? 1 : 0, borderColor: projectHomeDivider(token('foreground'), dark()) }}>
              <Text class="flex-1 text-foreground" style={{ numberOfLines: 1 }}>{title()}</Text>
              <Text class="text-xs text-muted-foreground">{formatRelativeShort(row().updated)}</Text>
            </Button>;
          }}</Each>
          <If when={state().online && state().complete && state().rows.length === 0}>
            <Text class="px-3 py-2 text-sm text-muted-foreground">{t('sessions.sidebar.group.empty.noSessionsInWorkspace')}</Text>
          </If>
          <If when={state().online && (state().rows.length > visible() || state().hasMore)}>
            <Button testID={`projects-remote-more-${project().id}`} class="items-center justify-center" activeStyle={rowPress()}
              style={{ minHeight: dimensions().rowHeight }} disabled={state().loading} onPress={() => {
                visible.set(visible() + 7);
                if (state().rows.length < visible() && state().hasMore) void props.list.more(props.entry.key);
              }}><Text class="text-sm text-muted-foreground">{t('sessions.sidebar.group.showMore')}</Text></Button>
          </If>
        </View>
      </View>
    </If>
  </View>;
}
