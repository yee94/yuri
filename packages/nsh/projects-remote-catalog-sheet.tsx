import { computed, effect, List, signal, Text, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { record } from './model';
import { NativeSheet } from './native-sheet';
import { createPageOperations } from './page-operations';
import { remoteProjectCatalogFrom, type RemoteProjectCatalog, type RemoteProjectGroup } from './projects-remote-catalog';

type CatalogRow = { host: RemoteProjectGroup; project: RemoteProjectGroup['projects'][number] | null };

export function ProjectsRemoteCatalogSheet(props: { active: boolean; open: boolean; onClose: () => void }) {
  const interactive = signal(false);
  const operations = createPageOperations(() => props.active && props.open && interactive());
  const catalog = signal<RemoteProjectCatalog | null>(null);
  const loading = signal(false), failed = signal(false), unsupported = signal(false);
  let hubId: string | undefined;
  const rows = computed(() => new Map<string, CatalogRow>((catalog()?.groups ?? []).flatMap(host => [
    [JSON.stringify([host.id]), { host, project: null }] as const,
    ...host.projects.map(project => [JSON.stringify([host.id, project.id]), { host, project }] as const),
  ])));
  const rowKeys = computed(() => [...rows().keys()]);

  operations.onRetire(() => {
    catalog.set(null);
    loading.set(false);
    failed.set(false);
    unsupported.set(false);
  });
  async function refresh() {
    const operation = operations.operation();
    if (!operation?.scope || !operation.current() || loading()) return;
    loading.set(true);
    try {
      const next = remoteProjectCatalogFrom(await operation.request('/api/hosts'));
      if (!operation.current()) return;
      if (hubId && next.hubId !== hubId) {
        catalog.set(null);
        unsupported.set(false);
        failed.set(true);
        return;
      }
      hubId = next.hubId;
      catalog.set(next);
      unsupported.set(!next.supported);
      failed.set(false);
    } catch (error) {
      if (!operation.current()) return;
      const status = record(error).status;
      const missing = status === 404 || status === 501;
      if (status === 401 || status === 403 || missing) catalog.set(null);
      unsupported.set(missing);
      failed.set(!missing);
    } finally {
      if (operation.current()) loading.set(false);
    }
  }
  effect(() => {
    const operation = operations.operation();
    if (operation?.current()) untracked(() => {
      if (operation.scope) void refresh();
      else unsupported.set(true);
    });
  });
  effect(() => {
    if (!props.active && props.open) untracked(close);
  });
  function close() { interactive.set(false); props.onClose(); }

  return <NativeSheet testID="projects-remote-catalog" open={props.open} detents={[.5, 1]} popupClass="px-5 pb-4 gap-3"
    onOpen={() => interactive.set(true)} onOpenChange={event => { if (!event.open) close(); }}>
    <View class="flex-row items-center gap-2">
      <View class="flex-1 gap-1">
        <Text role="header" class="text-lg font-semibold text-foreground">{t('mobile.projects.remote.title')}</Text>
        <Text class="text-xs text-muted-foreground">{t('mobile.projects.remote.readOnly')}</Text>
      </View>
      <Button testID="projects-remote-refresh" class="size-11 items-center justify-center" disabled={!operations.current() || loading()}
        accessibilityLabel={t(failed() ? 'layout.browserProvider.retry' : 'desktopHostSwitcher.actions.refresh')} onPress={() => { void refresh(); }}><Icon name="refresh" size={18} /></Button>
      <Button testID="projects-remote-close" class="size-11 items-center justify-center" accessibilityLabel={t('mobile.surface.closeAria')}
        onPress={close}><Icon name="close" size={20} /></Button>
    </View>
    <If when={loading() && !catalog()}><Text class="text-sm text-muted-foreground">{t('common.loading')}</Text></If>
    <If when={failed() || unsupported() || catalog()?.incomplete}><Text testID="projects-remote-unavailable" class="text-sm text-muted-foreground">{t('common.unavailable')}</Text></If>
    <If when={catalog()?.supported && !catalog()?.incomplete && !catalog()?.groups.length && !loading() && !failed()}>
      <Text class="text-sm text-muted-foreground">{t('mobile.sessions.empty.noProjectsTitle')}</Text>
    </If>
    <List class="flex-1" each={rowKeys()} keyExtractor={key => key}>{key => <If when={rows().get(key())}>{row =>
      <If when={row().project} else={<View class="flex-row items-center gap-2 py-2" testID={`projects-remote-host-${row().host.id}`}>
        <Text class="flex-1 text-sm font-semibold text-foreground">{row().host.name}</Text>
        <If when={row().host.unavailable}><Text class="text-xs text-muted-foreground">{t('common.unavailable')}</Text></If>
      </View>}>{project => <View class="pb-2">
        <View class="gap-1 rounded-xl bg-card px-3 py-2">
          <View class="flex-row items-center gap-2">
            <Text class="flex-1 text-sm text-foreground">{project().name}</Text>
            <If when={project().unavailable && !row().host.unavailable}><Text class="text-xs text-muted-foreground">{t('common.unavailable')}</Text></If>
          </View>
          <Each of={project().paths}>{path => <Text class="text-xs text-muted-foreground">{path()}</Text>}</Each>
        </View>
      </View>}</If>
    }</If>}</List>
  </NativeSheet>;
}
