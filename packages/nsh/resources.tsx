import { cleanup, computed, effect, host, lifecycle, reduceMotion, signal, token, untracked, colorScheme, locale, platform, View, Text, Scroll, Image, Clipboard, List, windowSize, type JSX, type ScrollRef } from 'nsh';
import { Button, Editor, Input, type EditorProps, type EditorRef } from 'nsh/base';
import { formatFileSize } from '../ui/src/lib/formatFileSize';
import { stripLeadingFrontmatter } from '../ui/src/lib/markdown/frontmatter';
import { NativeMessageText } from './message-text';
import { nativeMarkdownTableStyles } from './transcript-body-markdown';
import { createNativeSpeech, createNativeSpeechFollow, NativeSpeechAction, NativeSpeechFollowButton, type NativeSpeech } from './speech';
import { NativeToast, type ToastMessage } from './error-notice';
import { NativeAttachmentCard } from './attachment-card';
import { bindRemoteRequest, bindRequest, native, type RemoteRuntimeTarget } from './runtime';
import { app, epoch } from './state';
import { runtimeScopeFrom, sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { bindContactAttachmentRead, bindResourceRead, bindResourceStat } from './resources-request';
import { nativeMarkdownLink, type NativeMediaSource } from './attachment-presentation';
import { createResourceWatcher } from './resources-watcher';
import { ResourceSVGImage } from './resource-svg';
import { ResourceRasterPresentation } from './resource-raster-presentation';
import { NativeContentImage } from './native-image-preview';
import { Icon } from './Icon';
import { NativeFileTypeIcon } from './file-type-icon';
import { NativeFilePreviewUnavailable } from './file-preview-unavailable';
import { navigationIconActionClass } from './navigation-actions';
import { hasUIKitNavigation, SubviewNavigation } from './subview-navigation';
import { ResourceHtmlViewer } from './resource-html-viewer';
import { ResourceHTMLView, ResourceHTMLPresentationAnchor } from './resource-html-native';
import type { ResourceHtmlDialog, ResourceHtmlGui, ResourceHtmlInput, ResourceHtmlViewerController } from './resource-html-viewer-state';
import { t, language } from './i18n';
import { nativeChatTextStyle, nativeAppearance, nativeCodeTextViewStyles } from './appearance';
import { bindNativeGuiPluginPreview } from './gui-plugin-native-context-factory';
import { GuiAppsLoading, GuiPreviewContent } from './gui-apps-sheet';
import { guiFileWhitelisted, primeGuiFileWhitelist, removeGuiFileFromWhitelist } from './gui-file-hints';
import { createResourceGuiFile, type ResourceGuiState } from './resources-gui';
import { bindResourceWebPreview, resourceWebPreviewIntent } from './resource-web-preview';
import type { ResourceRetirementOwner } from './resource-retirement';
import { id, record, type ContactAttachment } from './model';
import { DirectResourcePreview } from './direct-resource-preview';
import { directResourcePreviewKind, resourceCanPreview, resourceEntries, resourceFence, resourceFindRoute, resourceKind, resourceName, resourceParent, resourcePath, resourceSearchEntries, resourceWatchable, resourceWithin, type ResourceContent, type ResourceEntry } from './resources-model';

const browserIconAction = 'size-10 shrink-0 items-center justify-center rounded-full active:bg-accent disabled:opacity-40';
const browserTitleStyle = () => ({ ...nativeChatTextStyle('uiLabel'), numberOfLines: 1, textOverflow: 'ellipsis' as const });
const browserIconColor = () => token('muted-foreground');
export type ResourcesBrowserProps = { directory: string; workspaceDirectories?: readonly string[]; path?: string; sessionId?: string; remote?: RemoteRuntimeTarget; active?: boolean; onClose?: () => void; onOpen?: (path: string) => void; expectedHost?: RuntimeScope | null; resumableHost?: boolean; retirementOwner?: (owner: ResourceRetirementOwner) => void; sheetClose?: () => void; speech?: NativeSpeech };

function createResourceNavigation(root: string, initialPath?: string) {
  const path = initialPath ? resourcePath(initialPath) : '';
  return { root, directory: signal(root), search: signal(''), preview: signal(path && path !== root && resourceWithin(path, root) ? path : ''), directPreview: signal('') };
}

function workspaceResourceRoots(root: string, members: readonly string[] | undefined): string[] {
  if (!members || members.length < 2) return [];
  try {
    const roots = [...new Set(members.map(resourcePath))];
    return roots.length > 1 && roots.includes(root) ? roots : [];
  } catch { return []; }
}

export function ResourcesBrowser(props: ResourcesBrowserProps) {
  const root = resourcePath(props.directory);
  const expectedHost = props.expectedHost === undefined ? undefined : runtimeScopeFrom(props.expectedHost);
  const roots = expectedHost ? workspaceResourceRoots(root, props.workspaceDirectories) : [];
  const navigation = createResourceNavigation(root, props.path);
  return <ResourceScopeBoundary expectedHost={expectedHost} resumableHost={props.resumableHost} retirementOwner={props.retirementOwner}
    unavailable={props.sheetClose ? () => <UnavailableResourceSheet close={props.sheetClose!} /> : undefined}
    suspended={props.sheetClose ? () => {
      const previewPath = navigation.preview();
      const title = previewPath ? resourceName(previewPath) : resourceName(navigation.directory());
      const host = expectedHost?.hostID ?? app.runtimeScope()?.hostID ?? app.connection()?.id;
      const gui = !!previewPath && !!host && guiFileWhitelisted(host, title);
      return <SuspendedResourceSheet close={props.sheetClose!} name={title} gui={gui} />;
    } : undefined}>
    {(scope, attach) => roots.length
      ? <WorkspaceResourcesBrowser {...props} expectedHost={scope} retirementOwner={attach} initial={navigation} roots={roots} />
      : <ResourcesBrowserOwner {...props} retirementOwner={attach} navigation={navigation} expectedHost={scope} />}
  </ResourceScopeBoundary>;
}

type ResourceNavigation = ReturnType<typeof createResourceNavigation>;

function WorkspaceResourcesBrowser(props: ResourcesBrowserProps & { initial: ResourceNavigation; roots: readonly string[] }) {
  const selected = signal(props.initial.root);
  const navigations = new Map(props.roots.map(root => [root, root === props.initial.root ? props.initial : createResourceNavigation(root)]));
  const labels = props.roots.map(root => ({ root, name: resourceName(root) }));
  const repeated = new Set(labels.filter(({ name }, index) => labels.findIndex(entry => entry.name === name) !== index).map(entry => entry.name));
  const choices = labels.map(({ root, name }) => ({ root, name: repeated.has(name) ? root : name }));
  let child: ResourceRetirementOwner | undefined, retiring = false;
  props.retirementOwner?.({ retire: async () => { retiring = true; await child?.retire(); } });
  return <Each of={[selected()]}>{root => {
    const currentRoot = root();
    const current = () => !retiring && selected() === currentRoot && props.active !== false;
    const navigation = navigations.get(currentRoot)!;
    return <ResourcesBrowserOwner {...props} active={current()} navigation={navigation}
      sessionId={currentRoot === props.initial.root ? props.sessionId : undefined} retirementOwner={owner => { child = owner; }}
      rootChoices={choices} selectRoot={next => {
        if (current() && next !== currentRoot && navigations.has(next) && !navigation.preview() && !navigation.directPreview()) selected.set(next);
      }} />;
  }}</Each>;
}

function UnavailableResourceSheet(props: { close: () => void }) {
  return <View class="flex-1 p-4 gap-3">
    <Button accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.close}><Icon name="close" size={20} /></Button>
    <Text class="text-muted-foreground">{t('mobile.files.error.readUnavailable')}</Text>
  </View>;
}

function SuspendedResourceSheet(props: { close: () => void; name?: string; gui?: boolean }) {
  return <View class="flex-1">
    <View class="min-h-14 px-3 flex-row items-center border-b border-border/50">
      <Text class="flex-1 min-w-0 text-foreground" style={{ ...nativeChatTextStyle('uiHeader'), numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{props.name ?? ''}</Text>
      <Button testID="session-resource-close" class="size-9 shrink-0 items-center justify-center rounded-lg active:bg-accent disabled:opacity-40" accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.close}><Icon name="close" size={20} color={browserIconColor()} /></Button>
    </View>
    <If when={props.gui}><GuiAppsLoading testID="resource-gui-loading" label={t('guiPlugins.preview.loadingTitle')} /></If>
  </View>;
}

/** Receipt changes revoke reads immediately but keep the display until retirement.
 * Only then may an unscoped boundary mount a replacement. An inherited receipt
 * remains fixed, so late child previews cannot upgrade an old parent's authority. */
function ResourceScopeBoundary(props: { expectedHost?: RuntimeScope | null; resumableHost?: boolean; retirementOwner?: (owner: ResourceRetirementOwner) => void; unavailable?: () => ReturnType<typeof View>; suspended?: () => ReturnType<typeof View>; children: (scope: RuntimeScope, attach: (owner: ResourceRetirementOwner) => void) => ReturnType<typeof View> }) {
  const hostID = props.expectedHost?.hostID ?? app.runtimeScope()?.hostID ?? app.connection()?.id;
  const initialConnection = app.connection();
  const pinnedIdentity = initialConnection && (!hostID || initialConnection.id === hostID)
    ? { id: initialConnection.id, url: initialConnection.url, authorizationID: initialConnection.authorizationID } : undefined;
  const inherited = props.expectedHost === undefined ? undefined : runtimeScopeFrom(props.expectedHost);
  const strictInherited = inherited !== undefined && !props.resumableHost;
  let hostRetired = false;
  const sameConnection = () => {
    if (hostRetired) return false;
    if (!pinnedIdentity) return true;
    const next = app.connection();
    if (next?.id !== pinnedIdentity.id || next?.url !== pinnedIdentity.url || next?.authorizationID !== pinnedIdentity.authorizationID) {
      hostRetired = true;
      return false;
    }
    return true;
  };
  const initialCurrent = runtimeScopeFrom(app.runtimeScope());
  const initial = initialCurrent && (!hostID || initialCurrent.hostID === hostID)
    && (inherited === undefined || sameRuntimeScope(inherited, initialCurrent))
    ? (inherited ?? initialCurrent) : undefined;
  if (!initial && inherited !== undefined) {
    props.retirementOwner?.({ retire: async () => {} });
    if (props.unavailable) return <View class="flex-1"><If when>{() => props.unavailable?.()}</If></View>;
    return <Each of={[] as RuntimeScope[]}>{scope => props.children(scope(), () => {})}</Each>;
  }
  const available = () => {
    const current = runtimeScopeFrom(app.runtimeScope());
    if (!current || (hostID && current.hostID !== hostID) || (strictInherited ? !sameRuntimeScope(inherited!, current) : !sameConnection())) return [];
    return [strictInherited ? inherited! : current];
  };
  const isSuspending = () => !strictInherited && !!hostID && sameConnection()
    && (!app.runtimeScope() || app.runtimeScope()?.hostID === hostID);
  let mountId = 0;
  const shown = signal<{ id: number; scope: RuntimeScope; generation: number } | undefined>(
    initial ? { id: ++mountId, scope: initial, generation: epoch() } : undefined,
  ), error = signal('');
  let child: ResourceRetirementOwner | undefined, live = true, exiting = false, failed = false;
  let requested: RuntimeScope | undefined = initial, requestedGeneration = epoch(), replacing: Promise<void> | undefined;
  const retire = async () => {
    exiting = true;
    if (replacing) await replacing;
    await child?.retire();
  };
  props.retirementOwner?.({ retire });
  cleanup(() => { live = false; exiting = true; void child?.retire().catch(() => {}); });
  function needsReplace(next: RuntimeScope | undefined, nextGeneration: number, current: { scope: RuntimeScope; generation: number } | undefined) {
    if (!next && !current) return false;
    return !sameRuntimeScope(next ?? null, current?.scope ?? null) || (!!next && !!current && current.generation !== nextGeneration);
  }
  function replace() {
    if (!live || exiting || failed || replacing) return;
    replacing = Promise.resolve().then(() => child?.retire()).then(() => {
      if (!live || exiting) return;
      child = undefined;
      shown.set(requested ? { id: ++mountId, scope: requested, generation: requestedGeneration } : undefined);
    }).catch(cause => { failed = true; if (live) error.set(String(cause)); }).finally(() => {
      replacing = undefined;
      if (live && !exiting && !failed && needsReplace(requested, requestedGeneration, shown())) replace();
    });
  }
  effect(() => {
    if (!live || exiting) return;
    const next = available()[0], nextGeneration = epoch(), previous = shown();
    const pendingChange = !!replacing && (!sameRuntimeScope(next ?? null, requested ?? null) || (!!next && requestedGeneration !== nextGeneration));
    if (!pendingChange && !needsReplace(next, nextGeneration, previous)) return;
    untracked(() => { requested = next; requestedGeneration = nextGeneration; replace(); });
  });
  const content = () => <Each of={shown() ? [shown()!] : []} key={entry => entry.id}>{entry => {
    const body = props.children(entry().scope, value => { child = value; });
    return <View class="flex-1">
    {body}
    <If when={!!error()}><Text class="text-destructive">{t('mobile.files.error.readUnavailable')}</Text><Button testID="resource-scope-retire-retry" class={browserIconAction} accessibilityLabel={t('contextPanel.preview.actions.retry')} onPress={() => { failed = false; error.set(''); replace(); }}><Icon name="refresh" size={18} /></Button></If>
  </View>;
  }}</Each>;
  if (props.unavailable || props.suspended) return <View class="flex-1"><If when={!shown() && isSuspending()}>{() => props.suspended?.()}</If><If when={!shown() && !isSuspending()}>{() => props.unavailable?.()}</If>{content()}</View>;
  return content();
}

function ResourcesBrowserOwner(props: ResourcesBrowserProps & { navigation: ResourceNavigation; rootChoices?: readonly { root: string; name: string }[]; selectRoot?: (root: string) => void }) {
  const expectedHost = runtimeScopeFrom(props.expectedHost === undefined ? app.runtimeScope() : props.expectedHost);
  const request = props.remote ? bindRemoteRequest(expectedHost, props.remote) : bindRequest(expectedHost), generation = epoch();
  let retiring = false, previewOwner: ResourceRetirementOwner | undefined;
  const active = () => !retiring && !!expectedHost && generation === epoch() && sameRuntimeScope(expectedHost, app.runtimeScope()) && props.active !== false && lifecycle() === 'active';
  const { root, directory, search, preview, directPreview } = props.navigation;
  const entries = signal<ResourceEntry[]>([]), busy = signal(true), error = signal('');
  const browserNotice = signal<ToastMessage | null>(null);
  const sheetPresenter = props.sheetClose && platform.os === 'ios' ? id() : undefined;
  const sheetPresenterReady = signal(false);
  const fence = resourceFence(epoch);
  const searching = () => !!search().trim();
  const parent = () => searching() ? null : resourceParent(directory(), root);
  let directOwner: ResourceRetirementOwner | undefined;
  function resetListing() {
    fence.cancel();
    entries.set([]);
    error.set('');
    busy.set(true);
  }
  function openDirectory(path: string) {
    if (path === directory()) return;
    resetListing(); search.set(''); directory.set(path);
  }
  props.retirementOwner?.({ retire: async () => { retiring = true; fence.cancel(); await Promise.all([previewOwner?.retire(), directOwner?.retire()]); } });
  cleanup(() => { retiring = true; fence.cancel(); });
  async function load() {
    if (!active()) return;
    const valid = fence.begin(), at = directory(), term = search().trim();
    busy.set(true); error.set('');
    try {
      // Search stays on this directory and uses the authoritative Host file.find route.
      const result = term ? await request(resourceFindRoute(at, term)) : await request(`/api/fs/list?path=${encodeURIComponent(at)}`);
      const next = term ? resourceSearchEntries(result, at, root) : resourceEntries(result, root);
      if (valid() && active()) entries.set(next);
    } catch (cause) { if (valid() && active()) error.set(String(cause)); }
    finally { if (valid() && active()) busy.set(false); }
  }
  effect(() => {
    if (retiring) return;
    const at = directory(), term = search();
    const visible = active();
    const timer = visible ? setTimeout(() => { if (directory() === at && search() === term) void load(); }, term.trim() ? 250 : 0) : undefined;
    cleanup(() => { clearTimeout(timer); fence.cancel(); });
  });
  function open(entry: ResourceEntry) {
    if (!active() || directPreview() || !resourceWithin(entry.path, root)) return;
    if (entry.isDirectory) openDirectory(entry.path);
    else if (directResourcePreviewKind(entry.path)) { props.onOpen?.(entry.path); directPreview.set(entry.path); }
    else { props.onOpen?.(entry.path); preview.set(entry.path); }
  }
  async function follow(path: string) {
    if (!active() || path === preview() || directPreview() || !resourceWithin(resourcePath(path), root)) return;
    const from = preview();
    if (directResourcePreviewKind(path)) {
      props.onOpen?.(path);
      directPreview.set(path);
      return;
    }
    if (props.sheetClose || props.rootChoices) await previewOwner?.retire();
    if (active() && preview() === from) { props.onOpen?.(path); preview.set(path); }
  }
  function openParent() { const path = parent(); if (path && active()) openDirectory(path); }
  const closeButton = (inNavigationBar = false) => props.sheetClose || props.onClose ? <Button testID="session-resource-close" class={inNavigationBar ? browserIconAction : `${browserIconAction} -ml-1`} accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.sheetClose ?? props.onClose}><Icon name="close" color={browserIconColor()} /></Button> : null;
  const refreshButton = () => <Button testID="resource-refresh" class={browserIconAction} disabled={busy()} accessibilityLabel={t('mobile.files.refreshAria')} onPress={() => void load()}>
    <View class={busy() && active() && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="refresh" color={browserIconColor()} /></View>
  </Button>;
  return <View class="flex-1 bg-background">
    <NativeToast testID="resource-browser-toast" active={active()} message={browserNotice()} />
    <If when={!!sheetPresenter}>{() => {
      sheetPresenterReady.set(false);
      return <ResourceHTMLPresentationAnchor config={{ owner: sheetPresenter!, expectedHost }} closing={false} closeAttempt={0}
        style={{ position: 'absolute', width: 0, height: 0 }} accessible={false} onReady={event => { if (event.owner === sheetPresenter) sheetPresenterReady.set(true); }} />;
    }}</If>
    <Each of={directPreview() ? [directPreview()] : []}>{path => <DirectResourcePreview kind="file" directory={root} path={path()} remote={props.remote}
      expectedHost={expectedHost} active={active()} presentationOwner={sheetPresenter} presentationReady={() => sheetPresenterReady()}
      retirementOwner={value => { directOwner = value; }}
      onClose={() => { if (directPreview() === path()) directPreview.set(''); }}
      onFallback={() => { if (directPreview() === path()) { directPreview.set(''); preview.set(path()); } }}
      onError={title => browserNotice.set({ kind: 'error', title })} />}</Each>
    <Each of={preview() ? [preview()] : []}>{path => <ResourcePreviewOwner kind="file" directory={root} path={path()} sessionId={props.sessionId} remote={props.remote} expectedHost={expectedHost} active={props.active}
      sheetClose={props.sheetClose} speech={props.speech} retirementOwner={value => { previewOwner = value; }} onClose={() => preview.set('')}
      onOpen={path => { void follow(path).catch(cause => error.set(String(cause))); }} />}</Each>
    <If when={!preview()}><View class="flex-1">
      <If when={hasUIKitNavigation() && !!parent()} else={<View class="h-14 flex-row items-center gap-2 px-3">
        {closeButton()}
        <If when={!!parent()}><Button testID="resource-parent" class={browserIconAction}
          accessibilityLabel={t('mobile.files.backToParentAria', { name: resourceName(parent() ?? root) })}
          onPress={openParent}><Icon name="arrow-left" color={browserIconColor()} /></Button></If>
        <Text class="flex-1 min-w-0 px-1 text-foreground" style={browserTitleStyle()}>{directory() === root ? t('mobile.files.rootDirectory') : resourceName(directory())}</Text>
        {refreshButton()}
      </View>}><SubviewNavigation barOnly title={resourceName(directory())} backID="resource-parent"
        backLabel={t('mobile.files.backToParentAria', { name: resourceName(parent() ?? root) })} onBack={openParent}
        actions={<View class="flex-row">{refreshButton()}{closeButton(true)}</View>} /></If>
      {props.rootChoices ? <View class="border-b border-border/30" style={{ height: 52 }}>
        <Scroll horizontal contentClass="px-3 py-1 flex-row gap-2 items-center" keyboardShouldPersistTaps="handled">
          <Each of={props.rootChoices}>{choice => <Button testID={`resource-root-${choice().root}`} accessibilityLabel={choice().root} selected={choice().root === root}
            class="min-h-11 max-w-full rounded-lg px-3 justify-center active:bg-accent selected:bg-secondary"
            onPress={() => { if (active() && !preview()) props.selectRoot?.(choice().root); }}>
            <Text class={choice().root === root ? 'text-sm font-semibold text-foreground' : 'text-sm text-muted-foreground'} style={browserTitleStyle()}>{choice().name}</Text>
          </Button>}</Each>
        </Scroll>
      </View> : null}
      <View class="relative mx-4 pb-2 pt-1">
        <Input testID="resource-search" class="h-11 min-w-0 rounded-lg bg-card pl-9 pr-3 text-foreground android:placeholder:text-foreground/70"
          style={{ ...nativeChatTextStyle('composer'), placeholderColor: platform.os === 'android' ? undefined : browserIconColor() }} value={search()}
          placeholder={t('mobile.files.search.placeholder')} accessibilityLabel={t('mobile.files.search.placeholder')}
          autoCapitalize="none" autoCorrect={false} returnKeyType="search"
          onChange={event => { if (event.value !== search()) { resetListing(); search.set(event.value); } }} />
        <View class="absolute left-3 top-[18px]" style={{ pointerEvents: 'none' }}><Icon name="search" size={16} color={browserIconColor()} /></View>
      </View>
      <If when={entries().length > 0}><List testID="resource-list" class="flex-1" contentClass="px-4 pb-3"
        keyboardShouldPersistTaps="handled" each={entries()} keyExtractor={entry => entry.path}>{(entry, index) => {
          const first = () => index() === 0;
          const last = () => index() === entries().length - 1;
          const meta = computed(() => {
            const file = entry();
            if (file.isDirectory) return '';
            return searching() ? file.path.slice(root === '/' ? 1 : root.length + 1) : formatFileSize(file.size);
          });
          return <Button class={`min-h-14 flex-row items-center gap-3 px-3 py-2.5 bg-card active:bg-accent border-x border-b ${first() || last() ? 'border-border/40' : 'border-border/30'} ${first() ? 'border-t rounded-t-2xl' : ''} ${last() ? 'rounded-b-2xl' : ''}`} onPress={() => open(entry())}>
            <If when={entry().isDirectory} else={<NativeFileTypeIcon path={entry().path} size={20} />}><Icon name="folder-3-fill" color={browserIconColor()} /></If>
            <Text class="flex-1 min-w-0 text-foreground" style={browserTitleStyle()}>{entry().name}</Text>
            <If when={!!meta()}><Text class="text-muted-foreground" style={{ ...nativeChatTextStyle('micro'), maxWidth: '50%', numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{meta()}</Text></If>
            <If when={entry().isDirectory}><Icon name="arrow-right-s" size={16} color={browserIconColor()} /></If>
          </Button>;
        }}</List></If>
      <If when={!!error() || entries().length === 0}>
        <If when={!!error() || busy() || searching()} else={<View class="mx-4 rounded-2xl border border-border/40 bg-card px-4 py-8"><Text class="text-center text-muted-foreground" style={nativeChatTextStyle('markdown')}>{t('mobile.files.empty.directory')}</Text></View>}>
          <View class={entries().length ? 'items-center px-6 pb-3' : 'flex-1 items-center justify-center gap-2 px-6'}>
            <If when={entries().length === 0}><View class={busy() && active() && !reduceMotion() ? 'animate-spin' : undefined}><Icon name={busy() ? 'loader-4' : 'folder-open-fill'} size={busy() ? 20 : 24} color={browserIconColor()} /></View></If>
            <Text class={error() ? 'text-center text-destructive' : 'text-center font-semibold text-foreground'} style={nativeChatTextStyle('uiLabel')}>{error() || (busy() ? '' : t('mobile.files.search.empty'))}</Text>
          </View>
        </If>
      </If>
    </View></If>
  </View>;
}

type ResourcePreviewProps = ResourcesBrowserProps & { path: string; targetLine?: number; guiPreview?: boolean };

export function ResourcePreview(props: ResourcePreviewProps) {
  const name = resourceName(props.path);
  const hostID = props.expectedHost?.hostID ?? app.runtimeScope()?.hostID ?? app.connection()?.id;
  const guiLikely = () => props.guiPreview !== false && !!hostID && guiFileWhitelisted(hostID, name);
  return <ResourceScopeBoundary {...props}
    unavailable={props.sheetClose ? () => <UnavailableResourceSheet close={props.sheetClose!} /> : undefined}
    suspended={props.sheetClose ? () => <SuspendedResourceSheet close={props.sheetClose!} name={name} gui={guiLikely()} /> : undefined}>
    {(scope, attach) => <ResourcePreviewOwner {...props} retirementOwner={attach} kind="file" expectedHost={scope} />}
  </ResourceScopeBoundary>;
}

export type ContactAttachmentPreviewProps = { file: ContactAttachment; expectedHost: RuntimeScope; active: boolean; onClose?: () => void; retirementOwner?: (owner: ResourceRetirementOwner) => void };

export function ContactAttachmentPreview(props: ContactAttachmentPreviewProps) {
  return <ResourceScopeBoundary expectedHost={runtimeScopeFrom(props.expectedHost)} retirementOwner={props.retirementOwner} unavailable={() => <View class="flex-1 gap-3"><Text class="text-sm text-muted-foreground">{t('mobile.files.error.previewExpired')}</Text><If when={!!props.onClose}><Button class={browserIconAction} accessibilityLabel={t('mobile.surface.closeAria')} onPress={() => props.onClose?.()}><Icon name="close" /></Button></If></View>}>{(scope, attach) => <ResourcePreviewOwner {...props} retirementOwner={attach} kind="contact" expectedHost={scope} />}</ResourceScopeBoundary>;
}

type LinkedMediaPreviewProps = { media: NativeMediaSource; expectedHost: RuntimeScope; resumableHost?: boolean; active?: boolean; sheetClose: () => void; retirementOwner: (owner: ResourceRetirementOwner) => void; onClose?: never };

export function LinkedMediaPreview(props: LinkedMediaPreviewProps) {
  return <ResourceScopeBoundary {...props} unavailable={() => <UnavailableResourceSheet close={props.sheetClose} />} suspended={() => <SuspendedResourceSheet close={props.sheetClose} />}>
    {(scope, attach) => <ResourcePreviewOwner {...props} retirementOwner={attach} kind="media" expectedHost={scope} />}
  </ResourceScopeBoundary>;
}

type ResourcePreviewOwnerProps = (ResourcePreviewProps & { kind: 'file' })
  | (ContactAttachmentPreviewProps & { kind: 'contact' }) | (LinkedMediaPreviewProps & { kind: 'media' });

function ResourcePreviewOwner(props: ResourcePreviewOwnerProps) {
  const expectedHost = runtimeScopeFrom(props.expectedHost === undefined ? app.runtimeScope() : props.expectedHost);
  const fs = () => props.kind === 'file' ? props : undefined;
  const remote = fs()?.remote;
  const readFile = bindResourceRead(expectedHost, native, remote ? { target: remote, directory: fs()!.directory } : undefined), readContact = bindContactAttachmentRead(expectedHost, native);
  const statFile = bindResourceStat(expectedHost, remote ? bindRemoteRequest(expectedHost, remote) : bindRequest(expectedHost), remote ? fs()?.directory : undefined);
  const webPreview = fs() ? bindResourceWebPreview(expectedHost, (name, body) => name === 'resources.web.present'
    ? native(name, body, { timeout: 0 }) : native(name, body), id, remote) : undefined;
  const name = () => props.kind === 'contact' ? props.file.name : props.kind === 'media' ? props.media.name : resourceName(props.path);
  const sheetClose = props.kind === 'contact' ? undefined : props.sheetClose;
  const sheetPresenter = sheetClose && platform.os === 'ios' ? id() : undefined;
  const sheetPresenterReady = signal(false);
  const sourceKey = () => props.kind === 'contact' ? JSON.stringify(['contact', props.file]) : props.kind === 'media' ? 'linked-media'
    : JSON.stringify(['file', resourcePath(props.path), props.sessionId, props.targetLine, props.guiPreview]);
  const targetLine = () => fs()?.targetLine;
  const generation = epoch();
  const content = signal<ResourceContent | null>(null), busy = signal(false), error = signal(''), source = signal(false);
  let contentSource = sourceKey();
  let cleanupLease = content()?.lease;
  const viewerOwner = id(), guiResolution = signal<ResourceHtmlGui>('preparing'), presenterReady = signal('');
  let imageViewer: { close: () => Promise<void> } | undefined;
  let htmlController: ResourceHtmlViewerController | undefined;
  const presentationKey = (owner?: ResourceHtmlDialog) => owner ? `${viewerOwner}_${owner.generation}` : undefined;
  const html = () => !!webPreview && !remote && /\.html?$/i.test(name());
  const fence = resourceFence(epoch);
  let disposed = false, readAuthority = true, retirement: Promise<void> | undefined, retired = false;
  const mediaActive = signal(true);
  const active = () => !disposed && readAuthority && mediaActive() && generation === epoch() && sameRuntimeScope(expectedHost, app.runtimeScope()) && (props.kind === 'contact' ? props.active === true : props.active !== false) && lifecycle() === 'active';
  const markdown = () => props.kind !== 'media' && (/\.(md|mdx|markdown)$/i.test(name()) || props.kind === 'contact' && props.file.mime.split(';')[0].trim().toLowerCase() === 'text/markdown');
  const rich = () => markdown() && !source() && targetLine() === undefined;
  const markdownBody = computed(() => markdown() && content()?.kind === 'text' ? stripLeadingFrontmatter(content()?.text ?? '') : '');
  const canReadAloud = () => active() && contentSource === sourceKey() && rich() && !!markdownBody().trim();
  const speechNotice = signal<ToastMessage | null>(null);
  const speech = fs()?.speech ?? (markdown() && targetLine() === undefined ? createNativeSpeech({ current: canReadAloud,
    onError: key => speechNotice.set({ kind: 'error', title: t(key) }),
  }) : undefined);
  const speechScroll = signal<ScrollRef | null>(null);
  const speechFollow = speech && createNativeSpeechFollow({ speech, viewport: speechScroll, current: canReadAloud, owns: owner => owner === viewerOwner });
  let previousMarkdown = '';
  effect(() => {
    if (!speech) return;
    const currentText = canReadAloud() ? markdownBody() : '';
    if (previousMarkdown && currentText !== previousMarkdown) untracked(() => {
      if (speech.target() === viewerOwner) void speech.stop('lifecycle').catch(() => {});
    });
    previousMarkdown = currentText;
  });
  const connection = app.connection();
  const appearanceScope = connection ? Object.freeze({ hostID: connection.id, generation, url: connection.url }) : null;
  const appearanceMatches = (value: ReturnType<typeof nativeAppearance.current>) => {
    const source = value?.sourceHost;
    return !!appearanceScope && !!source
      && source.hostID === appearanceScope.hostID
      && source.url === appearanceScope.url
      && source.generation === appearanceScope.generation;
  };
  const appearanceRebinding = (value: ReturnType<typeof nativeAppearance.current>) => {
    const source = value?.sourceHost;
    return !!appearanceScope && !!source
      && source.hostID === appearanceScope.hostID
      && source.url === appearanceScope.url
      && source.generation < appearanceScope.generation;
  };
  const guiState = signal<ResourceGuiState>({ preparing: false, matched: false, failed: false });
  const whitelistHost = fs() && expectedHost ? expectedHost.hostID : undefined;
  if (whitelistHost) void primeGuiFileWhitelist(whitelistHost);
  const guiWhitelisted = () => !!whitelistHost && guiFileWhitelisted(whitelistHost, name());
  // Whitelist-only: only files explicitly claimed by preloaded GUI plugins enter the GUI preview lane.
  // Unloaded or unmatched files go directly to Yuri's native file preview without launching a WebView.
  const usesGuiPreview = () => !!fs() && fs()?.guiPreview !== false && !markdown()
    && (!remote || !/\.html?$/i.test(name()))
    && !['video', 'audio'].includes(content()?.kind ?? resourceKind(name()))
    && guiWhitelisted();
  const inlineOwner = fs() && sheetClose ? viewerOwner : undefined;
  const waitingForGui = signal(!!inlineOwner && usesGuiPreview());
  const inlineTicket = signal<string | null>(null);
  const guiLoading = () => !!inlineOwner && waitingForGui() && !inlineTicket() && usesGuiPreview();
  if (inlineOwner) cleanup(host.on('plugins.preview.sheet', value => {
    const event = record(value);
    if (event.inlineOwner !== inlineOwner || typeof event.ticket !== 'string') return;
    if (event.open === true && active() && waitingForGui()) {
      inlineTicket.set(event.ticket);
    }
    else if (event.open === false && inlineTicket() === event.ticket) inlineTicket.set(null);
  }));
  const gui = fs() ? createResourceGuiFile({ expectedHost, active, changed: value => {
    if (disposed) return;
    guiState.set(value);
    if (value.failed) guiResolution.set('failed');
    else if (value.matched) guiResolution.set('matched');
    else if (value.preparing) guiResolution.set('preparing');
  }, unmatched: () => {
    if (disposed) return;
    guiResolution.set('unmatched');
    if (whitelistHost && !remote) removeGuiFileFromWhitelist(whitelistHost, name());
  }, capture: scope => {
    if (!appearanceScope) throw new Error('GUI_APPEARANCE_UNAVAILABLE');
    return bindNativeGuiPluginPreview({ expectedHost: scope, appearanceScope, appearance: nativeAppearance.current(), systemMode: colorScheme(),
      locale: language() === 'system' ? locale() : language(), t, identify: id, isCurrent: active, inlineOwner,
      call: (method, args) => method === 'plugins.preview.present'
        ? native(method, remote ? { ...args, remote } : args, { timeout: 0 }) : native(method, args) });
  } }) : undefined;
  const guiIntent = () => { const file = fs(); if (!file) throw new Error('resource_path_required'); return { directory: file.directory, path: file.path, ...(file.sessionId === undefined ? {} : { sessionId: file.sessionId }) }; };
  let readID: string | undefined, loadedScope = '', guiCycle = 0, lastVisible = false;
  let guiAwaitingAppearance: 'rebind' | 'initial' | null = null;
  type MarkdownMediaRead = { requestId: string; lease?: string; closing?: Promise<unknown> };
  let markdownMedia: MarkdownMediaRead | undefined;
  function cancelRead() {
    const requestId = readID; readID = undefined;
    if (requestId) void native('resources.cancel', { requestId }).catch(() => {});
  }
  function closeLease(lease: string, release = false) {
    void native('resources.close', { lease }).catch(() => {}).then(() => release ? native('resources.release', { lease }).catch(() => {}) : undefined);
  }
  function closeMarkdownMedia() {
    const media = markdownMedia;
    if (!media) return;
    media.closing ??= (media.lease
      ? native('resources.close', { lease: media.lease }).then(() => native('resources.release', { lease: media.lease }))
      : native('resources.cancel', { requestId: media.requestId })).then(() => { markdownMedia = undefined; })
      .catch(cause => { media.closing = undefined; throw cause; });
    return media.closing;
  }
  const watcher = props.kind === 'file' ? createResourceWatcher({ current: active, identity: sourceKey, available: () => !busy() && !inlineTicket(),
    stat: () => statFile(props.path), read: readContent, failed: cause => error.set(String(cause)) }) : undefined;
  function retire(): Promise<void> {
    if (retired) return Promise.resolve();
    if (retirement) return retirement;
    readAuthority = false; guiAwaitingAppearance = null; if (!disposed) mediaActive.set(false); watcher?.dispose(); fence.cancel(); cancelRead();
    if (!disposed) busy.set(false);
    const lease = cleanupLease;
    retirement = Promise.resolve().then(async () => {
      await Promise.all([gui?.dispose(), webPreview?.close(), htmlController?.dispose(), imageViewer?.close(), closeMarkdownMedia(), lease ? native('resources.close', { lease }) : undefined,
        speech?.state().messageID === viewerOwner ? speech.stop('lifecycle') : undefined]);
      if (lease) await native('resources.release', { lease });
      cleanupLease = undefined; retired = true;
    }).catch(cause => { if (!disposed) error.set(String(cause)); throw cause; }).finally(() => { retirement = undefined; });
    return retirement;
  }
  props.retirementOwner?.({ retire });
  cleanup(() => { disposed = true; htmlController?.detachDisplay(); void retire().catch(() => {}); });
  async function readContent() {
    if (!active() || busy()) return;
    cancelRead();
    const requestId = id(); readID = requestId;
    const valid = fence.begin(), readingSource = sourceKey(); busy.set(true); error.set('');
    try {
      const next = await (props.kind === 'contact' ? readContact(props.file, requestId) : props.kind === 'media'
        ? native<ResourceContent>('resources.read', { source: props.media, requestId, expectedHost }) : readFile(props.path, requestId)) as ResourceContent;
      if (!valid() || !active() || readingSource !== sourceKey()) { void native('resources.release', { lease: next.lease }).catch(() => {}); return; }
      const previous = content(); contentSource = readingSource; cleanupLease = next.lease; content.set(next);
      if (previous) closeLease(previous.lease, true);
      return next.stat;
    } catch (cause) {
      if (readID === requestId) cancelRead();
      if (valid() && active() && readingSource === sourceKey()) error.set(String(cause));
      throw cause;
    }
    finally { if (readID === requestId) readID = undefined; if (valid()) busy.set(false); }
  }
  const load = () => watcher ? watcher.refresh() : readContent().catch(() => {});
  const htmlInput = (): ResourceHtmlInput => ({ identity: JSON.stringify([expectedHost, fs()?.directory, fs()?.path]), active: active(),
    htmlFile: html() && content()?.kind === 'text' && contentSource === sourceKey(), targetLine: targetLine(), gui: usesGuiPreview() ? guiResolution() : 'bypassed' });
  async function openGUI(manual = false) {
    if (!gui) return;
    const cycle = guiCycle, identity = sourceKey();
    const current = () => cycle === guiCycle && active() && sourceKey() === identity;
    guiResolution.set('preparing');
    try {
      await htmlController?.update(htmlInput()); await htmlController?.waitRetired();
      if (!current()) return;
      if (inlineOwner) waitingForGui.set(true);
      await gui.open(guiIntent(), { manual });
      if (!current()) return;
      if (inlineOwner && guiState().matched) {
        if (props.onClose) await back();
        else sheetClose?.();
        return;
      }
      if (sheetClose && html() && guiState().failed) {
        await gui.close();
        if (current()) guiResolution.set('bypassed');
      }
    } catch (cause) {
      if (current()) { guiResolution.set('failed'); error.set(String(cause)); }
    }
    if (inlineOwner && current()) {
      waitingForGui.set(false);
      if (!content()) void load();
    }
  }
  effect(() => {
    if (disposed || !readAuthority) return;
    const scope = JSON.stringify([app.connection()?.id, app.runtimeScope(), epoch(), sourceKey()]), visible = active();
    untracked(() => {
      if (visible && lastVisible && scope === loadedScope) return;
      lastVisible = visible;
      guiCycle++;
      watcher?.pause(); fence.cancel(); cancelRead(); busy.set(false);
      if (scope !== loadedScope && visible) {
        loadedScope = scope;
        watcher?.reset();
        void closeMarkdownMedia()?.catch(() => {});
        const previous = content(); cleanupLease = undefined; content.set(null); source.set(false);
        if (previous) closeLease(previous.lease, true);
      }
      if (!visible) { guiAwaitingAppearance = null; void gui?.close(true).catch(cause => { if (!disposed) error.set(String(cause)); }); void webPreview?.close().catch(cause => { if (!disposed) error.set(String(cause)); }); void closeMarkdownMedia()?.catch(() => {}); const lease = content()?.lease; if (lease) closeLease(lease); return; }
      if (props.kind === 'file' && resourceWatchable(props.path)) watcher?.start();
      if (usesGuiPreview() && gui) {
        const currentAppearance = nativeAppearance.current();
        if (appearanceRebinding(currentAppearance) && !nativeAppearance.error?.()) {
          guiAwaitingAppearance = 'rebind';
          if (inlineOwner) waitingForGui.set(true);
        } else {
          guiAwaitingAppearance = appearanceMatches(currentAppearance) ? null : 'initial';
          void openGUI();
        }
      } else {
        guiAwaitingAppearance = null;
        waitingForGui.set(false);
        if (guiState().preparing || guiState().matched || guiState().failed) void gui?.close(true).catch(() => {});
      }
      // Source reads alongside GUI matching, as on Web; only a GUI match replaces it.
      if (!content()) void load();
    });
  });
  effect(() => {
    if (disposed || !readAuthority || !gui) return;
    const value = nativeAppearance.current();
    const appearanceError = nativeAppearance.error?.() ?? '';
    untracked(() => {
      if (!guiAwaitingAppearance || !active() || !usesGuiPreview()) return;
      if (appearanceMatches(value)) {
        const mode = guiAwaitingAppearance;
        guiAwaitingAppearance = null;
        if (mode === 'rebind' || guiState().failed) void openGUI(mode !== 'rebind');
        return;
      }
      if (guiAwaitingAppearance === 'rebind' && appearanceError) {
        guiAwaitingAppearance = null;
        void openGUI();
      }
    });
  });
  async function perform(action: string, owner?: ResourceHtmlDialog) {
    if (!active() || busy() || !content() || contentSource !== sourceKey()) return;
    const presenter = owner ? presentationKey(owner) : playback() ? sheetPresenter : undefined;
    if (owner && (presenterReady() !== presenter || htmlController?.state().dialog?.generation !== owner.generation || !htmlController.state().dialog?.open)) return;
    if (!owner && presenter && !sheetPresenterReady()) return;
    const valid = fence.begin(); busy.set(true); error.set('');
    void htmlController?.setPresentationPending(true);
    // Native completes when the player or system export window closes.
    try {
      const args = { lease: content()?.lease, action, ...(presenter ? { presentationOwner: presenter } : {}) };
      if (playback()) await native('resources.present', args, { timeout: 0 });
      else await native('resources.present', args);
    }
    catch (cause) {
      if (valid() && active()) {
        if (playback()) speechNotice.set({ kind: 'error', title: t('mobile.files.error.readUnavailable') });
        else error.set(String(cause));
      }
    }
    finally { void htmlController?.setPresentationPending(false); if (valid()) busy.set(false); }
  }
  async function previewHTML(href?: string) {
    const file = fs();
    if (!file || !webPreview || !active() || busy()) return;
    const current = fence.begin(); busy.set(true); error.set('');
    try { await webPreview.present({ directory: file.directory, ...(href === undefined ? { path: file.path } : { href }) }); }
    catch { if (current()) error.set(t('mobile.files.error.readUnavailable')); }
    finally { if (current()) busy.set(false); }
  }
  async function openMarkdownMedia(media: { path: string } | NativeMediaSource) {
    if (!expectedHost || !active() || busy() || markdownMedia || sheetPresenter && !sheetPresenterReady()) return;
    const pending: MarkdownMediaRead = { requestId: id() };
    const current = () => active() && markdownMedia === pending && !pending.closing;
    markdownMedia = pending;
    busy.set(true);
    try {
      const result = await ('path' in media && !('kind' in media) ? readFile(media.path, pending.requestId)
        : native<ResourceContent>('resources.read', { source: media, expectedHost, requestId: pending.requestId })) as ResourceContent;
      if (!current()) { closeLease(result.lease, true); return; }
      pending.lease = result.lease;
      if (!['audio', 'video'].includes(result.kind) || !resourceCanPreview(result)) throw new Error('invalid_media');
      await native('resources.present', { lease: result.lease, action: 'preview', ...(sheetPresenter ? { presentationOwner: sheetPresenter } : {}) }, { timeout: 0 });
    } catch {
      if (current()) speechNotice.set({ kind: 'error', title: t('mobile.files.error.readUnavailable') });
    } finally {
      if (markdownMedia === pending) {
        await closeMarkdownMedia()?.catch(() => {
          if (active()) speechNotice.set({ kind: 'error', title: t('mobile.files.error.readUnavailable') });
        });
        if (active() && !readID) busy.set(false);
      }
    }
  }
  async function chooseGUI() {
    if (!active() || !gui || !usesGuiPreview() || busy()) return;
    try {
      if (guiState().preparing) { await gui.close(); if (active()) guiResolution.set('bypassed'); return; }
      await openGUI(true);
    } catch (cause) { if (!disposed) { guiResolution.set('failed'); error.set(String(cause)); } }
  }
  async function back() {
    if (htmlController?.state().dialog) { await htmlController.back(); return; }
    try { await retire(); if (!disposed) props.onClose?.(); }
    catch (cause) { if (!disposed) error.set(String(cause)); }
  }
  const copyPath = () => { const file = fs(); if (file && active()) void Clipboard.writeText(file.path).catch(cause => error.set(String(cause))); };
  const copyContent = () => { if (active() && contentSource === sourceKey()) void Clipboard.writeText(content()?.text || '').catch(cause => error.set(String(cause))); };
  const iconAction = 'size-9 shrink-0 items-center justify-center rounded-lg active:bg-accent disabled:opacity-40';
  const readAloud = () => <If when={!!speech && canReadAloud()}>{() => speech ? <NativeSpeechAction speech={speech} messageID={viewerOwner} text={markdownBody()} file current={canReadAloud} /> : null}</If>;
  const closePreviewSheet = () => sheetClose ? <Button testID="session-resource-close" class={iconAction} accessibilityLabel={t('mobile.surface.closeAria')} onPress={sheetClose}><Icon name="close" size={20} color={browserIconColor()} /></Button> : null;
  const previewHeader = (controls: JSX.Element) => <View class="min-h-14 px-3 flex-row items-center border-b border-border/50">
    {props.onClose ? <Button testID="session-resource-back" class={iconAction} accessibilityLabel={t(fs() ? 'header.actions.backAria' : 'mobile.surface.closeAria')} onPress={() => { void back(); }}><Icon name={fs() ? 'arrow-left' : 'close'} size={20} color={browserIconColor()} /></Button> : null}
    <Text class="flex-1 min-w-0 text-foreground" style={{ ...nativeChatTextStyle('uiHeader'), numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{name()}</Text>
    {controls}
    {closePreviewSheet()}
  </View>;
  const canSystemPreview = () => { const value = content(); return !!value && resourceCanPreview(value); };
  const playback = () => content()?.kind === 'video' || content()?.kind === 'audio';
  const mediaActionsDisabled = () => busy() || (playback() && !!sheetPresenter && !sheetPresenterReady());
  // Like Web, only a file a plugin actually owns gets the preview/source toggle; ordinary files never do.
  const showGuiAction = () => usesGuiPreview() && (guiState().matched
    || (sheetClose ? guiState().failed && !html() : guiState().preparing || guiState().failed));
  const actions = (owner?: ResourceHtmlDialog) => owner ? <View class="flex-row items-center">
    <Button testID="resource-html-save" class={navigationIconActionClass('group')} disabled={busy() || !content() || presenterReady() !== presentationKey(owner)} accessibilityLabel={t('sessions.scheduledTasks.editor.actions.save')} onPress={() => { void perform('save', owner); }}><Icon name="download" size={18} /></Button>
    <Button testID="resource-html-share" class={navigationIconActionClass('group')} disabled={busy() || !content() || presenterReady() !== presentationKey(owner)} accessibilityLabel={t('sessions.sidebar.session.menu.share')} onPress={() => { void perform('share', owner); }}><Icon name="share-2" size={18} /></Button>
   </View> : <View testID="resource-inline-actions" class="flex-row shrink-0 items-center">
      {readAloud()}
      <If when={!sheetClose}><Button testID="resource-preview-refresh" class={iconAction} disabled={busy()} accessibilityLabel={t('mobile.files.refreshAria')} onPress={() => void load()}><Icon name="refresh" size={18} /></Button></If>
      <If when={showGuiAction()}><Button testID="resource-gui-preview" class={iconAction} disabled={busy()} accessibilityLabel={t(guiState().preparing ? 'filesView.editor.switchToEditMode' : 'filesView.editor.switchToPreviewMode')} onPress={() => { void chooseGUI(); }}><Icon name={guiState().preparing ? 'file-code' : 'eye'} size={18} /></Button></If>
      <If when={!!remote && /\.html?$/i.test(name())}><Button testID="resource-remote-html-preview" class={iconAction} disabled={busy()} accessibilityLabel={t('mobile.files.html.viewPreviewAria')} onPress={() => { void previewHTML(); }}><Icon name="eye" size={18} /></Button></If>
      <If when={!sheetClose && content()?.kind === 'text' && targetLine() === undefined && markdown()}><Button class={iconAction} accessibilityLabel={t(source() ? 'mobile.files.html.viewPreviewAria' : 'mobile.files.html.viewSourceAria')} onPress={() => source.set(!source())}><Icon name={source() ? 'eye' : 'file-code'} size={18} /></Button></If>
      <If when={canSystemPreview() && content()?.kind === 'svg'}><Button testID="resource-svg-preview" class={iconAction} disabled={busy()} accessibilityLabel={t('mobile.files.html.fullscreenAria')} onPress={() => void perform('preview')}><Icon name="fullscreen" size={18} /></Button></If>
      <If when={canSystemPreview() && content()?.kind === 'pdf'}><Button testID="resource-media-preview" class={iconAction} disabled={busy()} accessibilityLabel={t('mobile.files.html.viewPreviewAria')} onPress={() => void perform('preview')}><Icon name="eye" size={18} /></Button></If>
      <If when={content()?.kind === 'text' && !html()}>
        <Button class={iconAction} accessibilityLabel={t('mobile.files.copyContentAria')} onPress={copyContent}><Icon name="file-copy" size={18} /></Button>
      </If>
      <If when={!!fs() && (content()?.kind !== 'text' || html())}>
        <Button class={iconAction} accessibilityLabel={t('mobile.files.copyPathAria')} onPress={copyPath}><Icon name="clipboard" size={18} /></Button>
      </If>
      <If when={!!content() && (!sheetClose || content()?.kind !== 'text')}>
        <Button class={iconAction} disabled={mediaActionsDisabled()} accessibilityLabel={t('sessions.scheduledTasks.editor.actions.save')} onPress={() => void perform('save')}><Icon name="download" size={18} /></Button>
        <Button class={iconAction} disabled={mediaActionsDisabled()} accessibilityLabel={t('sessions.sidebar.session.menu.share')} onPress={() => void perform('share')}><Icon name="share-2" size={18} /></Button>
      </If>
    </View>;
  const blockingReadError = () => !!error() && !busy() && !content();
  const status = () => <View>
    {error() && !blockingReadError() ? sheetClose ? <Button class={iconAction} accessibilityLabel={t('contextPanel.preview.actions.retry')} onPress={() => void load()}><Icon name="refresh" size={18} /></Button> : <Text class="text-destructive">{error()}</Text> : null}
    {usesGuiPreview() && guiState().failed && (!sheetClose || !content()) ? <Text class="text-muted-foreground">{t('guiPlugins.error')}</Text> : null}
  </View>;
  const renderSource = () => content()?.kind === 'text' ? <If when={rich()} else={
    <ResourceSourceEditor value={content()?.text ?? ''} name={name()} targetLine={targetLine()} />
  }><View class="flex-1"><Scroll class="flex-1" contentClass="p-4"
    ref={speechFollow ? value => speechScroll.set(value) : undefined} onScroll={speechFollow?.onScroll} onScrollDragStart={speechFollow?.pause}
    onTouchStartCapture={speechFollow?.onTouchStart} onTouchEndCapture={speechFollow?.onTouchEnd} onTouchCancelCapture={speechFollow?.onTouchEnd}>
    <NativeMessageText selectable links="report" current={active} styles={{ ...nativeCodeTextViewStyles(), ...nativeMarkdownTableStyles() }} markdown={markdownBody()}
      speech={speech} speechMessageID={viewerOwner} speechFollow={speechFollow}
      renderImage={image => {
        const file = fs();
        if (file) {
          const path = resolveResourceImagePath(file.path, image.src, file.directory);
          if ((!sheetClose || remote) && path) return <ResourcePreview directory={file.directory} path={path} remote={remote} expectedHost={expectedHost} guiPreview={false} />;
          const url = path ? `file://${path.split('/').map(encodeURIComponent).join('/')}` : image.src.trim();
          if (path || /^(?:https?:|data:image\/)/i.test(url)) return <NativeAttachmentCard file={{ url, filename: image.alt, mime: 'image/*' }}
            target={{ kind: 'session', directory: file.directory, id: file.sessionId ?? '', title: '' }} current={active} />;
          return <Text>{t('mobile.files.error.readUnavailable')}</Text>;
        }
        if (!active() || contentSource !== sourceKey()) return <Text>{t('mobile.files.error.readUnavailable')}</Text>;
        return /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(image.src) ? <Image class="w-full h-64" src={image.src} /> : <Text>{t('mobile.files.error.readUnavailable')}</Text>;
    }} onLinkPress={event => {
      const file = fs();
      if (!file || !active()) return;
      const directory = resourceParent(file.path, resourcePath(file.directory)) ?? file.directory;
      const link = expectedHost ? nativeMarkdownLink(event.url, { kind: 'session', directory, title: '', id: file.sessionId ?? '', remote }, expectedHost.hostID, app.connection()?.url) : null;
      if (link?.kind === 'publicMedia' || link?.kind === 'inlineMedia' || link?.kind === 'remoteMedia') { void openMarkdownMedia(link); return; }
      if (link?.kind === 'file' && ['audio', 'video'].includes(resourceKind(link.path)) && resourceWithin(link.path, resourcePath(file.directory))) {
        if (file.onOpen) file.onOpen(link.path);
        else if (!remote) void openMarkdownMedia({ path: link.path });
        return;
      }
      const path = resolveResourceLink(file.path, event.url, file.directory);
      if (path) file.onOpen?.(path);
      else if (resourceWebPreviewIntent({ directory: file.directory, href: event.url }).supported) void previewHTML(event.url);
    }} /></Scroll><If when={!!speech && canReadAloud() && !!speechFollow?.visible()}><View class="absolute right-4 bottom-4">
      {speech && speechFollow ? <NativeSpeechFollowButton speech={speech} resume={speechFollow.resume} /> : null}
    </View></If></View></If> : null;
  const previewUnavailable = () => {
    const value = content();
    if (!value || contentSource !== sourceKey() || guiState().matched) return false;
    // Text/source (including HTML), SVG and raster images have their own display/error owners.
    // The generic native presenter capability does not describe those renderers.
    if (value.kind === 'text' || value.kind === 'svg' || value.kind === 'image') return false;
    return value.kind === 'binary' || value.preview === 'unsupported';
  };
  const rasterRenderer = computed(() => {
    const value = content();
    if (!value || value.kind !== 'image') return undefined;
    return (fullscreen: boolean) => fullscreen
      ? <ResourceRasterPresentation config={{ lease: value.lease, expectedHost, active: active() && content()?.lease === value.lease }} />
      : <Image class="w-full h-full" style={{ objectFit: 'contain' }} src={value.thumbnail} />;
  });
  const renderRaster = () => {
    const value = content();
    const width = sheetClose ? Math.max(1, windowSize().width - 32) : undefined;
    return <NativeContentImage testID="resource-raster-thumbnail" src={value?.thumbnail ?? ''} label={name()} active={active() && contentSource === sourceKey()} current={active}
      width={value?.width} height={value?.height} frameWidth={width} frameHeight={width && value?.width && value.height ? width * value.height / value.width : undefined}
      renderImage={rasterRenderer()} retirementOwner={owner => { imageViewer = owner; }} />;
  };
  return <View class="flex-1">
    <If when={!inlineTicket() && !guiLoading()}>
    <NativeToast testID="resource-speech-toast" active={active()} message={speechNotice()} />
    <If when={!!sheetPresenter && (playback() || rich())}>{() => {
      sheetPresenterReady.set(false);
      return <ResourceHTMLPresentationAnchor config={{ owner: sheetPresenter!, expectedHost }} closing={false} closeAttempt={0}
        style={{ position: 'absolute', width: 0, height: 0 }} accessible={false} onReady={event => { if (event.owner === sheetPresenter) sheetPresenterReady.set(true); }} />;
    }}</If>
    <If when={!html()}>{previewHeader(actions())}{status()}{renderSource()}</If>
      <ResourceHtmlViewer inlineVisible={html()} input={htmlInput()} title={name()} identifyMount={id} onBack={() => { void back(); }} controllerReady={value => { htmlController = value; }} renderInlineHeader={previewHeader}
         closePreview={async owner => {
           if (!webPreview) throw new Error('resource_web_scope_required');
          await webPreview.closeOwner(owner);
        }} renderSource={renderSource} renderStatus={status} renderActions={actions}
         presentationAnchor={(owner, lifecycle) => { const key = presentationKey(owner)!; return <ResourceHTMLPresentationAnchor config={{ owner: key, expectedHost }} closing={lifecycle.closing} closeAttempt={lifecycle.closeAttempt} style={{ position: 'absolute', width: 0, height: 0 }} accessible={false}
           onReady={event => { if (event.owner === key && htmlController?.state().dialog?.generation === owner.generation) presenterReady.set(key); }}
           onOpened={event => { if (event.owner === key) lifecycle.opened(); }} onClosed={event => { if (event.owner === key) lifecycle.closed(); }}
           onCloseFailed={event => { if (event.owner === key) lifecycle.failed(event.attempt); }}
          onFailed={() => { error.set(t('mobile.files.error.readUnavailable')); }} />; }}
        renderPreview={mount => {
          const file = fs(), original = untracked(content);
          if (!file || !original || original.kind !== 'text') throw new Error('resource_html_content_required');
          const key = mount.presentation === 'fullScreen' ? presentationKey(htmlController?.state().dialog ?? undefined) : undefined;
          const config = Object.freeze({ owner: mount.owner, expectedHost, directory: file.directory, path: file.path, lease: original.lease, ...(key ? { presentationOwner: key } : {}) });
          return <ResourceHTMLView testID="resource-html-native" class="flex-1" config={config} onFailed={event => htmlController?.previewFailed(event.owner)} />;
        }} />
    {content()?.kind === 'image' ? sheetClose ? <Scroll class="flex-1" contentClass="p-4">{renderRaster()}</Scroll> : renderRaster() : null}
    {content()?.kind === 'svg' ? <View class="flex-1"><ResourceSVGImage testID="resource-svg-image" class="w-full h-64" config={{ lease: content()!.lease, expectedHost, active: active() && contentSource === sourceKey() }} /></View> : null}
    <If when={playback() && canSystemPreview()}><View class="flex-1 items-center justify-center">
      <Button testID="resource-media-preview" class="size-14 rounded-full items-center justify-center bg-secondary active:bg-accent disabled:opacity-40"
        accessibilityLabel={t('mobile.files.media.playAria')} disabled={mediaActionsDisabled()} onPress={() => void perform('preview')}><Icon name="play" size={26} /></Button>
    </View></If>
    <If when={blockingReadError()}><NativeFilePreviewUnavailable error testID="resource-preview-read-error"
      message={sheetClose ? t('mobile.files.error.readUnavailable') : error()} retry={sheetClose ? () => { void load(); } : undefined} /></If>
    {previewUnavailable() ? <View class={sheetClose ? 'flex-1 items-center justify-center px-6' : ''}><Text testID="resource-preview-unavailable" class="text-muted-foreground">{t(sheetClose ? 'filesView.binary.description' : 'mobile.files.error.readUnavailable')}</Text></View> : null}
    </If>
    <If when={!!inlineTicket() || guiLoading()}>
      <Each of={inlineTicket() ? [inlineTicket()!] : []}>{ticket =>
        <GuiPreviewContent testID="resource-gui-inline" ticket={ticket()} class="flex-1" />
      }</Each>
      <If when={!inlineTicket()}>
        {previewHeader(null)}
        <GuiAppsLoading testID="resource-gui-loading" label={t('guiPlugins.preview.loadingTitle')} />
      </If>
    </If>
  </View>;
}

function ResourceSourceEditor(props: { value: string; name: string; targetLine?: number }) {
  const codeStyle = computed(() => nativeChatTextStyle('code'));
  const target = computed(() => {
    const line = props.targetLine;
    if (line === undefined || !Number.isSafeInteger(line) || line < 1 || line > props.value.length + 1) return undefined;
    if (props.value.split(/\r\n?|\n/, line).length === line) return { line: line - 1, column: 0 };
  });
  const decorations = computed(() => {
    const position = target();
    return position ? [{ range: { start: position, end: position }, lineClass: 'bg-accent' }] : [];
  });
  let editor: EditorRef | undefined;
  let revealedLine: number | undefined;
  const revealTarget: NonNullable<EditorProps['onScroll']> = ({ size }) => {
    const position = target();
    if (!editor || !position || position.line === revealedLine || size.height <= 0 || size.width <= 0) return;
    revealedLine = position.line;
    editor.revealPosition(position, true);
  };

  return <>
    <NativeToast testID="resource-target-line-toast" message={props.targetLine !== undefined && !target() ? { kind: 'info', title: t('diffView.actions.openFileAtFirstChangedLine') } : null} />
    <Editor testID="resource-source-editor" class="flex-1 bg-background"
      ref={value => { editor = value; }} onScroll={props.targetLine === undefined ? undefined : revealTarget}
      value={props.value} language={props.name} readOnly lineNumbers softWrap decorations={decorations()}
      folding={false} activeLine={false} indentGuides={false} completion={false} scrollBeyondLastLine={false}
      fontFamily={codeStyle().fontFamily} fontSize={codeStyle().fontSize} lineHeight={20 * codeStyle().fontSize / 13}
      classes={{ content: 'p-0', gutter: 'py-0', lineNumber: 'text-muted-foreground' }}
      accessibilityLabel={props.name} />
  </>;
}

export function resolveResourceLink(base: string, href: string, root: string): string | null {
  if (!href || /^[a-z][a-z\d+.-]*:|^\/\/|^#/i.test(href)) return null;
  try { const path = resourcePath(href.startsWith('/') ? decodeURIComponent(href) : base.slice(0, base.lastIndexOf('/') + 1) + decodeURIComponent(href)); return resourceWithin(path, resourcePath(root)) ? path : null; } catch { return null; }
}
function resolveResourceImagePath(base: string, source: string, root: string): string | null {
  const href = source.trim().split(/[?#]/, 1)[0];
  if (!href || /^[a-z][a-z\d+.-]*:|^[/\\]{2}/i.test(href)) return null;
  let filename = href;
  try { filename = decodeURIComponent(href); } catch { /* A literal percent can belong to the file name. */ }
  try {
    const path = resourcePath(/^[/\\]/.test(filename) ? filename : base.slice(0, base.lastIndexOf('/') + 1) + filename);
    return resourceWithin(path, resourcePath(root)) ? path : null;
  } catch { return null; }
}
