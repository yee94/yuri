import { mobilePressClass } from './mobile-press-motion';
import { unique } from 'radashi';
import { cleanup, computed, effect, host, reduceMotion, signal, token, untracked, colorScheme, locale, platform, View, Text, Scroll, Image, Canvas, Clipboard, List, windowSize, type JSX, type ScrollRef } from 'nsh';
import { Button, Editor, Input, type EditorProps, type EditorRef } from 'nsh/base';
import { formatFileSize } from '../ui/src/lib/formatFileSize';
import { stripLeadingFrontmatter } from '../ui/src/lib/markdown/frontmatter';
import { createActive, createStore, createTimeout } from './kit';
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
import { createNativeMediaSaver } from './native-media-save';
import { parseResourceProgressEvent } from './native-media-save-core';
import { Icon } from './Icon';
import { NativeFileTypeIcon } from './file-type-icon';
import { fileNonPreviewableArtworkSource, NativeFilePreviewUnavailable } from './file-preview-unavailable';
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

const sheetIconAction = () => navigationIconActionClass('sheet');
const titleStyle = (kind: 'uiLabel' | 'uiHeader' = 'uiLabel') => ({ ...nativeChatTextStyle(kind), numberOfLines: 1, textOverflow: 'ellipsis-middle' as const });
const iconColor = () => token('muted-foreground'), hostIdOf = (expectedHost?: RuntimeScope | null) => expectedHost?.hostID ?? app.runtimeScope()?.hostID ?? app.connection()?.id;
const closeLease = (lease?: string, release = false) => { if (lease) void native('resources.close', { lease }).catch(() => {}).then(() => (release ? native('resources.release', { lease }).catch(() => {}) : undefined)); };
const sameTarget = (aS: RuntimeScope | undefined, aG: number, bS: RuntimeScope | undefined, bG: number) => (!aS && !bS) || (!!aS && !!bS && sameRuntimeScope(aS, bS) && aG === bG);

export type ResourcesBrowserProps = { directory: string; workspaceDirectories?: readonly string[]; path?: string; sessionId?: string; remote?: RemoteRuntimeTarget; active?: boolean; onClose?: () => void; onOpen?: (path: string) => void; expectedHost?: RuntimeScope | null; resumableHost?: boolean; retirementOwner?: (owner: ResourceRetirementOwner) => void; sheetClose?: () => void; speech?: NativeSpeech };
type IconName = Parameters<typeof Icon>[0]['name'];
type ResourceNavigation = ReturnType<typeof createResourceNavigation>;
const ActionBtn = (p: { testID?: string; class?: string; disabled?: boolean; label: string; icon: IconName; size?: number; color?: string; onPress?: () => void }) => (
  <Button testID={p.testID} class={p.class ?? sheetIconAction()} disabled={p.disabled} accessibilityLabel={p.label} onPress={p.onPress}><Icon name={p.icon} size={p.size ?? 18} color={p.color} /></Button>
);
const createSheetAnchor = (enabled: boolean, expectedHost: RuntimeScope | null) => {
  const owner = enabled && platform.os === 'ios' ? id() : undefined, ready = signal(false);
  return { owner, ready, Anchor: () => { ready.set(false); return <ResourceHTMLPresentationAnchor config={{ owner: owner!, expectedHost }} closing={false} closeAttempt={0} style={{ position: 'absolute', width: 0, height: 0 }} accessible={false} onReady={e => { if (e.owner === owner) ready.set(true); }} />; } };
};
const createResourceNavigation = (root: string, initialPath?: string) => { const path = initialPath ? resourcePath(initialPath) : ''; return { root, directory: signal(root), search: signal(''), preview: signal(path && path !== root && resourceWithin(path, root) ? path : ''), directPreview: signal('') }; };
const workspaceResourceRoots = (root: string, members?: readonly string[]): string[] => { if (!members || members.length < 2) return []; try { const roots = unique(members.map(resourcePath)); return roots.length > 1 && roots.includes(root) ? roots : []; } catch { return []; } };

/** Receipt changes revoke reads immediately; unscoped boundaries mount replacements only after retirement. */
function ResourceScopeBoundary(props: {
  expectedHost?: RuntimeScope | null; resumableHost?: boolean; retirementOwner?: (owner: ResourceRetirementOwner) => void;
  sheetClose?: () => void; suspendedInfo?: () => { name?: string; gui?: boolean }; unavailable?: () => ReturnType<typeof View>;
  children: (scope: RuntimeScope, attach: (owner: ResourceRetirementOwner) => void) => ReturnType<typeof View>;
}) {
  const hostID = hostIdOf(props.expectedHost), conn = app.connection(), pinned = conn && (!hostID || conn.id === hostID) ? { id: conn.id, url: conn.url, authorizationID: conn.authorizationID } : undefined;
  const inherited = props.expectedHost === undefined ? undefined : runtimeScopeFrom(props.expectedHost), strict = inherited !== undefined && !props.resumableHost;
  const unavailable = props.unavailable ?? (props.sheetClose ? () => <View class="flex-1 p-4 gap-3"><Button accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.sheetClose}><Icon name="close" size={20} /></Button><Text class="text-muted-foreground">{t('mobile.files.error.readUnavailable')}</Text></View> : undefined);
  const suspended = props.sheetClose ? () => { const info = props.suspendedInfo?.(); return <View class="flex-1"><View class="min-h-14 px-4 flex-row items-center gap-2"><Text class="flex-1 min-w-0 text-foreground" style={titleStyle('uiHeader')}>{info?.name ?? ''}</Text><ActionBtn testID="session-resource-close" label={t('mobile.surface.closeAria')} icon="close" size={18} onPress={props.sheetClose} /></View><If when={info?.gui}><GuiAppsLoading testID="resource-gui-loading" label={t('guiPlugins.preview.loadingTitle')} /></If></View>; } : undefined;
  let hostRetired = false, mountId = 0, child: ResourceRetirementOwner | undefined, exiting = false, failed = false, replacing: Promise<void> | undefined;
  const sameConn = () => (hostRetired ? false : !pinned ? true : (() => { const n = app.connection(); return n?.id === pinned.id && n?.url === pinned.url && n?.authorizationID === pinned.authorizationID ? true : (hostRetired = true, false); })());
  const cur0 = runtimeScopeFrom(app.runtimeScope()), initial = cur0 && (!hostID || cur0.hostID === hostID) && (inherited === undefined || sameRuntimeScope(inherited, cur0)) ? (inherited ?? cur0) : undefined;
  if (!initial && inherited !== undefined) { props.retirementOwner?.({ retire: async () => {} }); return unavailable ? <View class="flex-1"><If when>{() => unavailable()}</If></View> : <Each of={[] as RuntimeScope[]}>{s => props.children(s(), () => {})}</Each>; }
  const available = () => { const cur = runtimeScopeFrom(app.runtimeScope()); return !cur || (hostID && cur.hostID !== hostID) || (strict ? !sameRuntimeScope(inherited!, cur) : !sameConn()) ? undefined : (strict ? inherited! : cur); };
  const isSuspending = () => !strict && !!hostID && sameConn() && (!app.runtimeScope() || app.runtimeScope()?.hostID === hostID);
  let requested: RuntimeScope | undefined = initial, requestedGen = epoch();
  const alive = createActive(undefined, false), [state, setState] = createStore({ shown: (initial ? { id: ++mountId, scope: initial, generation: requestedGen } : undefined) as { id: number; scope: RuntimeScope; generation: number } | undefined, error: '' });
  props.retirementOwner?.({ retire: async () => { exiting = true; if (replacing) await replacing; await child?.retire(); } });
  cleanup(() => { exiting = true; void child?.retire().catch(() => {}); });
  function replace() {
    if (!alive() || exiting || failed || replacing) return;
    replacing = Promise.resolve().then(() => child?.retire()).then(() => { if (!alive() || exiting) return; child = undefined; setState('shown', requested ? { id: ++mountId, scope: requested, generation: requestedGen } : undefined); })
      .catch(cause => { failed = true; if (alive()) setState('error', String(cause)); }).finally(() => { replacing = undefined; const cur = state.shown(); if (alive() && !exiting && !failed && !sameTarget(requested, requestedGen, cur?.scope, cur?.generation ?? 0)) replace(); });
  }
  effect(() => { if (!alive() || exiting) return; const next = available(), nextGen = epoch(), prev = state.shown(); if ((replacing && !sameTarget(next, nextGen, requested, requestedGen)) || !sameTarget(next, nextGen, prev?.scope, prev?.generation ?? 0)) untracked(() => { requested = next; requestedGen = nextGen; replace(); }); });
  const content = () => <Each of={state.shown() ? [state.shown()!] : []} key={e => e.id}>{entry => <View class="flex-1">{props.children(entry().scope, v => { child = v; })}<If when={!!state.error()}><Text class="text-destructive">{t('mobile.files.error.readUnavailable')}</Text><ActionBtn testID="resource-scope-retire-retry" label={t('contextPanel.preview.actions.retry')} icon="refresh" onPress={() => { failed = false; setState('error', ''); replace(); }} /></If></View>}</Each>;
  return unavailable || suspended ? <View class="flex-1"><If when={!state.shown() && isSuspending()}>{() => suspended?.()}</If><If when={!state.shown() && !isSuspending()}>{() => unavailable?.()}</If>{content()}</View> : content();
}

export function ResourcesBrowser(props: ResourcesBrowserProps) {
  const root = resourcePath(props.directory), expectedHost = props.expectedHost === undefined ? undefined : runtimeScopeFrom(props.expectedHost);
  const roots = expectedHost ? workspaceResourceRoots(root, props.workspaceDirectories) : [], navigation = createResourceNavigation(root, props.path);
  return <ResourceScopeBoundary expectedHost={expectedHost} resumableHost={props.resumableHost} retirementOwner={props.retirementOwner} sheetClose={props.sheetClose} suspendedInfo={() => { const p = navigation.preview(), title = p ? resourceName(p) : resourceName(navigation.directory()), hid = hostIdOf(expectedHost); return { name: title, gui: !!p && !!hid && guiFileWhitelisted(hid, title) }; }}>
    {(scope, attach) => {
      if (!roots.length) return <ResourcesBrowserOwner {...props} retirementOwner={attach} navigation={navigation} expectedHost={scope} />;
      const selected = signal(root), navigations = new Map(roots.map(r => [r, r === root ? navigation : createResourceNavigation(r)]));
      const labels = roots.map(r => ({ root: r, name: resourceName(r) })), repeated = new Set(labels.filter(({ name }, i) => labels.findIndex(e => e.name === name) !== i).map(e => e.name));
      const choices = labels.map(({ root: r, name }) => ({ root: r, name: repeated.has(name) ? r : name }));
      let child: ResourceRetirementOwner | undefined, retiring = false;
      attach({ retire: async () => { retiring = true; await child?.retire(); } });
      return <Each of={[selected()]}>{cur => {
        const currentRoot = cur(), nav = navigations.get(currentRoot)!, isCurrent = () => !retiring && selected() === currentRoot && props.active !== false;
        return <ResourcesBrowserOwner {...props} expectedHost={scope} active={isCurrent()} navigation={nav} sessionId={currentRoot === root ? props.sessionId : undefined} retirementOwner={o => { child = o; }} rootChoices={choices} selectRoot={next => { if (isCurrent() && next !== currentRoot && navigations.has(next) && !nav.preview() && !nav.directPreview()) selected.set(next); }} />;
      }}</Each>;
    }}
  </ResourceScopeBoundary>;
}

function ResourcesBrowserOwner(props: ResourcesBrowserProps & { navigation: ResourceNavigation; rootChoices?: readonly { root: string; name: string }[]; selectRoot?: (root: string) => void }) {
  const expectedHost = runtimeScopeFrom(props.expectedHost === undefined ? app.runtimeScope() : props.expectedHost), request = props.remote ? bindRemoteRequest(expectedHost, props.remote) : bindRequest(expectedHost), generation = epoch();
  let retiring = false, previewOwner: ResourceRetirementOwner | undefined, directOwner: ResourceRetirementOwner | undefined;
  const active = createActive(() => !retiring && !!expectedHost && generation === epoch() && sameRuntimeScope(expectedHost, app.runtimeScope()) && props.active !== false);
  const { root, directory, search, preview, directPreview } = props.navigation, [state, setState] = createStore({ entries: [] as ResourceEntry[], busy: true, error: '', browserNotice: null as ToastMessage | null });
  const sheet = createSheetAnchor(!!props.sheetClose, expectedHost), fence = resourceFence(epoch), loadTimer = createTimeout();
  const searching = () => !!search().trim(), parent = () => (searching() ? null : resourceParent(directory(), root)), spinClass = () => (state.busy() && active() && !reduceMotion() ? 'animate-spin' : undefined);
  const resetListing = () => { fence.cancel(); setState({ entries: [], error: '', busy: true }); }, openDirectory = (path: string) => { if (path !== directory()) { resetListing(); search.set(''); directory.set(path); } };
  props.retirementOwner?.({ retire: async () => { retiring = true; fence.cancel(); loadTimer.clear(); await Promise.all([previewOwner?.retire(), directOwner?.retire()]); } });
  cleanup(() => { retiring = true; fence.cancel(); });

  async function load() {
    if (!active()) return;
    const valid = fence.begin(), at = directory(), term = search().trim(); setState({ busy: true, error: '' });
    try { const res = await request(term ? resourceFindRoute(at, term) : `/api/fs/list?path=${encodeURIComponent(at)}`); if (valid() && active()) setState('entries', term ? resourceSearchEntries(res, at, root) : resourceEntries(res, root)); }
    catch (cause) { if (valid() && active()) setState('error', String(cause)); }
    finally { if (valid() && active()) setState('busy', false); }
  }
  effect(() => { if (retiring) return; const at = directory(), term = search(), visible = active(); loadTimer.clear(); if (visible) loadTimer.schedule(() => { if (directory() === at && search() === term) void load(); }, term.trim() ? 250 : 0); cleanup(() => { loadTimer.clear(); fence.cancel(); }); });
  const openFile = (path: string) => { props.onOpen?.(path); (directResourcePreviewKind(path) ? directPreview : preview).set(path); };
  const open = (entry: ResourceEntry) => { if (active() && !directPreview() && resourceWithin(entry.path, root)) { if (entry.isDirectory) openDirectory(entry.path); else openFile(entry.path); } };
  async function follow(path: string) {
    if (!active() || path === preview() || directPreview() || !resourceWithin(resourcePath(path), root)) return;
    const from = preview();
    if (directResourcePreviewKind(path)) { openFile(path); return; }
    if (props.sheetClose || props.rootChoices) await previewOwner?.retire();
    if (active() && preview() === from) openFile(path);
  }
  const openParent = () => { const p = parent(); if (p && active()) openDirectory(p); };
  const closeButton = (inNav = false) => props.sheetClose || props.onClose ? <ActionBtn testID="session-resource-close" class={inNav ? navigationIconActionClass('group') : sheetIconAction()} label={t('mobile.surface.closeAria')} icon="close" size={18} onPress={props.sheetClose ?? props.onClose} /> : null;
  const refreshButton = (inNav = false) => <Button testID="resource-refresh" class={inNav ? navigationIconActionClass('group') : sheetIconAction()} disabled={state.busy()} accessibilityLabel={t('mobile.files.refreshAria')} onPress={() => void load()}><View class={spinClass()}><Icon name="refresh" size={18} /></View></Button>;

  return <View class="flex-1 bg-background">
    <NativeToast testID="resource-browser-toast" active={active()} message={state.browserNotice()} />
    <If when={!!sheet.owner}>{() => sheet.Anchor()}</If>
    <Each of={directPreview() ? [directPreview()] : []}>{path => <DirectResourcePreview kind="file" directory={root} path={path()} remote={props.remote} expectedHost={expectedHost} active={active()} presentationOwner={sheet.owner} presentationReady={sheet.ready} retirementOwner={v => { directOwner = v; }} onClose={() => { if (directPreview() === path()) directPreview.set(''); }} onFallback={() => { if (directPreview() === path()) { directPreview.set(''); preview.set(path()); } }} onError={title => setState('browserNotice', { kind: 'error', title })} />}</Each>
    <Each of={preview() ? [preview()] : []}>{path => <ResourcePreviewOwner kind="file" directory={root} path={path()} sessionId={props.sessionId} remote={props.remote} expectedHost={expectedHost} active={props.active} sheetClose={props.sheetClose} speech={props.speech} retirementOwner={v => { previewOwner = v; }} onClose={() => preview.set('')} onOpen={next => { void follow(next).catch(cause => setState('error', String(cause))); }} />}</Each>
    <If when={!preview()}><View class="flex-1">
      <If when={hasUIKitNavigation() && !!parent()} else={<View class="h-14 flex-row items-center gap-2 px-4">{closeButton()}<If when={!!parent()}><ActionBtn testID="resource-parent" label={t('mobile.files.backToParentAria', { name: resourceName(parent() ?? root) })} icon="arrow-left" size={18} onPress={openParent} /></If><Text class="flex-1 min-w-0 px-1 text-foreground" style={titleStyle()}>{directory() === root ? t('mobile.files.rootDirectory') : resourceName(directory())}</Text>{refreshButton()}</View>}><SubviewNavigation barOnly title={resourceName(directory())} backID="resource-parent" backLabel={t('mobile.files.backToParentAria', { name: resourceName(parent() ?? root) })} onBack={openParent} actions={<View class="flex-row items-center gap-2">{refreshButton(true)}{closeButton(true)}</View>} /></If>
      {props.rootChoices ? <View style={{ height: 52 }}><Scroll horizontal contentClass="px-3 py-1 flex-row gap-2 items-center" keyboardShouldPersistTaps="handled"><Each of={props.rootChoices}>{c => <Button testID={`resource-root-${c().root}`} accessibilityLabel={c().root} selected={c().root === root} class={`min-h-11 max-w-full rounded-lg px-3 justify-center ${mobilePressClass('control')} selected:bg-secondary`} onPress={() => { if (active() && !preview()) props.selectRoot?.(c().root); }}><Text class={c().root === root ? 'text-sm font-semibold text-foreground' : 'text-sm text-muted-foreground'} style={titleStyle()}>{c().name}</Text></Button>}</Each></Scroll></View> : null}
      <View class="relative mx-4 pb-2 pt-1">
        <Input testID="resource-search" class="h-11 min-w-0 rounded-lg bg-card pl-9 pr-3 text-foreground android:placeholder:text-foreground/70" style={{ ...nativeChatTextStyle('composer'), placeholderColor: platform.os === 'android' ? undefined : iconColor() }} value={search()} placeholder={t('mobile.files.search.placeholder')} accessibilityLabel={t('mobile.files.search.placeholder')} autoCapitalize="none" autoCorrect={false} returnKeyType="search" onChange={e => { if (e.value !== search()) { resetListing(); search.set(e.value); } }} />
        <View class="absolute left-3 top-[18px]" style={{ pointerEvents: 'none' }}><Icon name="search" size={16} color={iconColor()} /></View>
      </View>
      <If when={state.entries().length > 0}><List testID="resource-list" class="flex-1" contentClass="px-4 pb-3" keyboardShouldPersistTaps="handled" each={state.entries()} keyExtractor={e => e.path}>{(entry, index) => {
        const first = () => index() === 0, last = () => index() === state.entries().length - 1, meta = computed(() => { const f = entry(); return f.isDirectory ? '' : searching() ? f.path.slice(root === '/' ? 1 : root.length + 1) : formatFileSize(f.size); });
        return <Button class={`min-h-14 flex-row items-center gap-3 px-3 py-2.5 bg-card ${mobilePressClass('row')} border-x border-b ${first() || last() ? 'border-border/40' : 'border-border/30'} ${first() ? 'border-t rounded-t-2xl' : ''} ${last() ? 'rounded-b-2xl' : ''}`} onPress={() => open(entry())}>
          <If when={entry().isDirectory} else={<NativeFileTypeIcon path={entry().path} size={20} />}><Icon name="folder-3-fill" color={iconColor()} /></If>
          <Text class="flex-1 min-w-0 text-foreground" style={titleStyle()}>{entry().name}</Text>
          <If when={!!meta()}><Text class="text-muted-foreground" style={{ ...nativeChatTextStyle('micro'), maxWidth: '50%', numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{meta()}</Text></If>
          <If when={entry().isDirectory}><Icon name="arrow-right-s" size={16} color={iconColor()} /></If>
        </Button>;
      }}</List></If>
      <If when={!!state.error() || !state.entries().length}>
        <If when={!!state.error() || state.busy() || searching()} else={<View class="mx-4 rounded-2xl border border-border/40 bg-card px-4 py-8"><Text class="text-center text-muted-foreground" style={nativeChatTextStyle('markdown')}>{t('mobile.files.empty.directory')}</Text></View>}>
          <View class={state.entries().length ? 'items-center px-6 pb-3' : 'flex-1 items-center justify-center gap-2 px-6'}>
            <If when={!state.entries().length}><View class={spinClass()}><Icon name={state.busy() ? 'loader-4' : 'folder-open-fill'} size={state.busy() ? 20 : 24} color={iconColor()} /></View></If>
            <Text class={state.error() ? 'text-center text-destructive' : 'text-center font-semibold text-foreground'} style={nativeChatTextStyle('uiLabel')}>{state.error() || (state.busy() ? '' : t('mobile.files.search.empty'))}</Text>
          </View>
        </If>
      </If>
    </View></If>
  </View>;
}

type ResourcePreviewProps = ResourcesBrowserProps & { path: string; targetLine?: number; guiPreview?: boolean };
export type ContactAttachmentPreviewProps = { file: ContactAttachment; expectedHost: RuntimeScope; active: boolean; onClose?: () => void; retirementOwner?: (owner: ResourceRetirementOwner) => void };
type LinkedMediaPreviewProps = { media: NativeMediaSource; expectedHost: RuntimeScope; resumableHost?: boolean; active?: boolean; sheetClose: () => void; retirementOwner: (owner: ResourceRetirementOwner) => void; onClose?: never };
type ResourcePreviewOwnerProps = (ResourcePreviewProps & { kind: 'file' }) | (ContactAttachmentPreviewProps & { kind: 'contact' }) | (LinkedMediaPreviewProps & { kind: 'media' });

export function ResourcePreview(props: ResourcePreviewProps) {
  const name = resourceName(props.path), hid = hostIdOf(props.expectedHost);
  return <ResourceScopeBoundary expectedHost={props.expectedHost} resumableHost={props.resumableHost} retirementOwner={props.retirementOwner} sheetClose={props.sheetClose} suspendedInfo={() => ({ name, gui: props.guiPreview !== false && !!hid && guiFileWhitelisted(hid, name) })}>{(scope, attach) => <ResourcePreviewOwner {...props} retirementOwner={attach} kind="file" expectedHost={scope} />}</ResourceScopeBoundary>;
}
export function ContactAttachmentPreview(props: ContactAttachmentPreviewProps) {
  return <ResourceScopeBoundary expectedHost={runtimeScopeFrom(props.expectedHost)} retirementOwner={props.retirementOwner} unavailable={() => <View class="flex-1 gap-3"><Text class="text-sm text-muted-foreground">{t('mobile.files.error.previewExpired')}</Text><If when={!!props.onClose}><ActionBtn label={t('mobile.surface.closeAria')} icon="close" size={18} onPress={() => props.onClose?.()} /></If></View>}>{(scope, attach) => <ResourcePreviewOwner {...props} retirementOwner={attach} kind="contact" expectedHost={scope} />}</ResourceScopeBoundary>;
}
export function LinkedMediaPreview(props: LinkedMediaPreviewProps) {
  return <ResourceScopeBoundary expectedHost={props.expectedHost} resumableHost={props.resumableHost} retirementOwner={props.retirementOwner} sheetClose={props.sheetClose}>{(scope, attach) => <ResourcePreviewOwner {...props} retirementOwner={attach} kind="media" expectedHost={scope} />}</ResourceScopeBoundary>;
}

function ResourcePreviewOwner(props: ResourcePreviewOwnerProps) {
  const expectedHost = runtimeScopeFrom(props.expectedHost === undefined ? app.runtimeScope() : props.expectedHost), fs = () => (props.kind === 'file' ? props : undefined), remote = fs()?.remote;
  const readFile = bindResourceRead(expectedHost, native, remote ? { target: remote, directory: fs()!.directory } : undefined), readContact = bindContactAttachmentRead(expectedHost, native);
  const statFile = bindResourceStat(expectedHost, remote ? bindRemoteRequest(expectedHost, remote) : bindRequest(expectedHost), remote ? fs()?.directory : undefined);
  const webPreview = fs() ? bindResourceWebPreview(expectedHost, (n, body) => (n === 'resources.web.present' ? native(n, body, { timeout: 0 }) : native(n, body)), id, remote) : undefined;
  const name = () => (props.kind === 'contact' ? props.file.name : props.kind === 'media' ? props.media.name : resourceName(props.path)), sheetClose = props.kind === 'contact' ? undefined : props.sheetClose;
  const sheet = createSheetAnchor(!!sheetClose, expectedHost), targetLine = () => fs()?.targetLine, generation = epoch(), viewerOwner = id(), fence = resourceFence(epoch), alive = createActive(undefined, false);
  const sourceKey = () => props.kind === 'contact' ? JSON.stringify(['contact', props.file]) : props.kind === 'media' ? 'linked-media' : JSON.stringify(['file', resourcePath(props.path), props.sessionId, props.targetLine, props.guiPreview]);

  // `content` must stay the first `null`-initialized signal for `resources-request.test.ts` preloaded fixtures.
  const [state, setState] = createStore({ content: null as ResourceContent | null, busy: false, error: '', source: false, guiResolution: 'preparing' as ResourceHtmlGui, presenterReady: '', mediaActive: true, speechNotice: null as ToastMessage | null, speechScroll: null as ScrollRef | null, guiState: { preparing: false, matched: false, failed: false } as ResourceGuiState, waitingForGui: false, inlineTicket: null as string | null });
  let contentSource = sourceKey(), cleanupLease = state.content()?.lease, imageViewer: { close: () => Promise<void> } | undefined, htmlController: ResourceHtmlViewerController | undefined;
  let readAuthority = true, retirement: Promise<void> | undefined, retired = false, readID: string | undefined, loadedScope = '', guiCycle = 0, lastVisible = false, guiAwaitingAppearance: 'rebind' | 'initial' | null = null, markdownMedia: { requestId: string; lease?: string; closing?: Promise<unknown> } | undefined;

  const presentationKey = (owner?: ResourceHtmlDialog) => (owner ? `${viewerOwner}_${owner.generation}` : undefined), html = () => !!webPreview && !remote && /\.html?$/i.test(name());
  const active = createActive(() => readAuthority && state.mediaActive() && generation === epoch() && sameRuntimeScope(expectedHost, app.runtimeScope()) && (props.kind === 'contact' ? props.active === true : props.active !== false));
  const markdown = () => props.kind !== 'media' && (/\.(md|mdx|markdown)$/i.test(name()) || (props.kind === 'contact' && props.file.mime.split(';')[0].trim().toLowerCase() === 'text/markdown'));
  const rich = () => markdown() && !state.source() && targetLine() === undefined, markdownBody = computed(() => (markdown() && state.content()?.kind === 'text' ? stripLeadingFrontmatter(state.content()?.text ?? '') : ''));
  const canReadAloud = () => active() && contentSource === sourceKey() && rich() && !!markdownBody().trim(), notifyError = (key: Parameters<typeof t>[0] = 'mobile.files.error.readUnavailable') => setState('speechNotice', { kind: 'error', title: t(key) });
  const speech = fs()?.speech ?? (markdown() && targetLine() === undefined ? createNativeSpeech({ current: canReadAloud, onError: notifyError }) : undefined);
  const speechFollow = speech && createNativeSpeechFollow({ speech, viewport: state.speechScroll, current: canReadAloud, owns: owner => owner === viewerOwner });
  let previousMarkdown = '';
  effect(() => { if (!speech) return; const text = canReadAloud() ? markdownBody() : ''; if (previousMarkdown && text !== previousMarkdown) untracked(() => { if (speech.target() === viewerOwner) void speech.stop('lifecycle').catch(() => {}); }); previousMarkdown = text; });

  const conn = app.connection(), appearanceScope = conn ? Object.freeze({ hostID: conn.id, generation, url: conn.url }) : null;
  const appearanceRelation = (v: ReturnType<typeof nativeAppearance.current>) => { const src = v?.sourceHost; return !appearanceScope || !src || src.hostID !== appearanceScope.hostID || src.url !== appearanceScope.url ? 'none' : src.generation === appearanceScope.generation ? 'match' : src.generation < appearanceScope.generation ? 'rebind' : 'none'; };
  const whitelistHost = fs() && expectedHost ? expectedHost.hostID : undefined;
  if (whitelistHost) void primeGuiFileWhitelist(whitelistHost);
  // Whitelist-only: only files explicitly claimed by preloaded GUI plugins enter the GUI preview lane.
  const usesGuiPreview = () => !!fs() && fs()?.guiPreview !== false && !markdown() && (!remote || !/\.html?$/i.test(name())) && !['video', 'audio'].includes(state.content()?.kind ?? resourceKind(name())) && !!whitelistHost && guiFileWhitelisted(whitelistHost, name());
  const inlineOwner = fs() && sheetClose ? viewerOwner : undefined;
  if (inlineOwner && usesGuiPreview()) setState('waitingForGui', true);
  const guiLoading = () => !!inlineOwner && state.waitingForGui() && !state.inlineTicket() && usesGuiPreview();
  if (inlineOwner) cleanup(host.on('plugins.preview.sheet', value => { const e = record(value); if (e.inlineOwner === inlineOwner && typeof e.ticket === 'string') { if (e.open === true && active() && state.waitingForGui()) setState('inlineTicket', e.ticket); else if (e.open === false && state.inlineTicket() === e.ticket) setState('inlineTicket', null); } }));

  const gui = fs() ? createResourceGuiFile({
    expectedHost, active,
    changed: v => { if (alive()) setState({ guiState: v, ...(v.failed ? { guiResolution: 'failed' } : v.matched ? { guiResolution: 'matched' } : v.preparing ? { guiResolution: 'preparing' } : {}) }); },
    unmatched: () => { if (alive()) { setState('guiResolution', 'unmatched'); if (whitelistHost && !remote) removeGuiFileFromWhitelist(whitelistHost, name()); } },
    capture: scope => { if (!appearanceScope) throw new Error('GUI_APPEARANCE_UNAVAILABLE'); return bindNativeGuiPluginPreview({ expectedHost: scope, appearanceScope, appearance: nativeAppearance.current(), systemMode: colorScheme(), locale: language() === 'system' ? locale() : language(), t, identify: id, isCurrent: active, inlineOwner, call: (method, args) => method === 'plugins.preview.present' ? native(method, remote ? { ...args, remote } : args, { timeout: 0 }) : native(method, args) }); },
  }) : undefined;
  const guiIntent = () => { const f = fs(); if (!f) throw new Error('resource_path_required'); return { directory: f.directory, path: f.path, ...(f.sessionId === undefined ? {} : { sessionId: f.sessionId }) }; };
  const cancelRead = () => { const req = readID; readID = undefined; if (req) void native('resources.cancel', { requestId: req }).catch(() => {}); };
  const transfer = signal<number | null | undefined>(undefined);
  const savedLease = signal('');
  let stopProgress: (() => void) | undefined;
  const clearProgress = () => {
    stopProgress?.(); stopProgress = undefined;
    transfer.set(undefined);
  };
  const closeMarkdownMedia = () => { const m = markdownMedia; return m ? (m.closing ??= (m.lease ? native('resources.close', { lease: m.lease }).then(() => native('resources.release', { lease: m.lease })) : native('resources.cancel', { requestId: m.requestId })).then(() => { markdownMedia = undefined; }).catch(c => { m.closing = undefined; throw c; })) : undefined; };
  const watcher = props.kind === 'file' ? createResourceWatcher({ current: active, identity: sourceKey, available: () => !state.busy() && !state.inlineTicket(), stat: () => statFile(props.path), read: readContent, failed: cause => setState('error', String(cause)) }) : undefined;

  function retire(): Promise<void> {
    if (retired) return Promise.resolve();
    if (retirement) return retirement;
    readAuthority = false; guiAwaitingAppearance = null; if (alive()) setState({ mediaActive: false, busy: false });
    watcher?.dispose(); fence.cancel(); cancelRead(); clearProgress(); const lease = cleanupLease;
    return retirement = Promise.resolve().then(async () => {
      await Promise.all([gui?.dispose(), webPreview?.close(), htmlController?.dispose(), imageViewer?.close(), closeMarkdownMedia(), lease ? native('resources.close', { lease }) : undefined, speech?.state().messageID === viewerOwner ? speech.stop('lifecycle') : undefined]);
      if (lease) await native('resources.release', { lease });
      cleanupLease = undefined; retired = true;
    }).catch(cause => { if (alive()) setState('error', String(cause)); throw cause; }).finally(() => { retirement = undefined; });
  }
  props.retirementOwner?.({ retire });
  cleanup(() => { htmlController?.detachDisplay(); void retire().catch(() => {}); });

  async function readContent() {
    if (!active() || state.busy()) return;
    cancelRead(); const requestId = id(), valid = fence.begin(), readingSource = sourceKey(); readID = requestId; setState({ busy: true, error: '' });
    try {
      const next = await (props.kind === 'contact' ? readContact(props.file, requestId) : props.kind === 'media' ? native<ResourceContent>('resources.read', { source: props.media, requestId, expectedHost }) : readFile(props.path, requestId)) as ResourceContent;
      if (!valid() || !active() || readingSource !== sourceKey()) { void native('resources.release', { lease: next.lease }).catch(() => {}); return; }
      const previous = state.content(); contentSource = readingSource; cleanupLease = next.lease; setState('content', next); closeLease(previous?.lease, true); return next.stat;
    } catch (cause) { if (readID === requestId) cancelRead(); if (valid() && active() && readingSource === sourceKey()) setState('error', String(cause)); throw cause; }
    finally { if (readID === requestId) readID = undefined; if (valid()) setState('busy', false); }
  }
  const load = () => (watcher ? watcher.refresh() : readContent().catch(() => {}));
  const htmlInput = (): ResourceHtmlInput => ({ identity: JSON.stringify([expectedHost, fs()?.directory, fs()?.path]), active: active(), htmlFile: html() && state.content()?.kind === 'text' && contentSource === sourceKey(), targetLine: targetLine(), gui: usesGuiPreview() ? state.guiResolution() : 'bypassed' });

  async function openGUI(manual = false) {
    if (!gui) return;
    const cycle = guiCycle, identity = sourceKey(), current = () => cycle === guiCycle && active() && sourceKey() === identity;
    setState('guiResolution', 'preparing');
    try {
      await htmlController?.update(htmlInput()); await htmlController?.waitRetired();
      if (!current()) return;
      if (inlineOwner) setState('waitingForGui', true);
      await gui.open(guiIntent(), { manual });
      if (!current()) return;
      if (inlineOwner && state.guiState().matched) { if (props.onClose) await back(); else sheetClose?.(); return; }
      if (sheetClose && html() && state.guiState().failed) { await gui.close(); if (current()) setState('guiResolution', 'bypassed'); }
    } catch (cause) { if (current()) setState({ guiResolution: 'failed', error: String(cause) }); }
    if (inlineOwner && current()) { setState('waitingForGui', false); if (!state.content()) void load(); }
  }

  effect(() => {
    if (!alive() || !readAuthority) return;
    const scope = JSON.stringify([app.connection()?.id, app.runtimeScope(), epoch(), sourceKey()]), visible = active();
    untracked(() => {
      if (visible && lastVisible && scope === loadedScope) return;
      lastVisible = visible; guiCycle++; watcher?.pause(); fence.cancel(); cancelRead(); clearProgress(); setState('busy', false);
      if (scope !== loadedScope && visible) { loadedScope = scope; watcher?.reset(); void closeMarkdownMedia()?.catch(() => {}); const prev = state.content(); cleanupLease = undefined; setState({ content: null, source: false }); closeLease(prev?.lease, true); }
      if (!visible) { guiAwaitingAppearance = null; const onErr = (c: unknown) => { if (alive()) setState('error', String(c)); }; void gui?.close(true).catch(onErr); void webPreview?.close().catch(onErr); void closeMarkdownMedia()?.catch(() => {}); closeLease(state.content()?.lease); return; }
      if (props.kind === 'file' && resourceWatchable(props.path)) watcher?.start();
      if (usesGuiPreview() && gui) { const rel = appearanceRelation(nativeAppearance.current()); if (rel === 'rebind' && !nativeAppearance.error?.()) { guiAwaitingAppearance = 'rebind'; if (inlineOwner) setState('waitingForGui', true); } else { guiAwaitingAppearance = rel === 'match' ? null : 'initial'; void openGUI(); } }
      else { guiAwaitingAppearance = null; setState('waitingForGui', false); const gs = state.guiState(); if (gs.preparing || gs.matched || gs.failed) void gui?.close(true).catch(() => {}); }
      if (!state.content()) void load();
    });
  });
  effect(() => {
    if (!alive() || !readAuthority || !gui) return;
    const value = nativeAppearance.current(), err = nativeAppearance.error?.() ?? '';
    untracked(() => {
      if (!guiAwaitingAppearance || !active() || !usesGuiPreview()) return;
      if (appearanceRelation(value) === 'match') { const mode = guiAwaitingAppearance; guiAwaitingAppearance = null; if (mode === 'rebind' || state.guiState().failed) void openGUI(mode !== 'rebind'); }
      else if (guiAwaitingAppearance === 'rebind' && err) { guiAwaitingAppearance = null; void openGUI(); }
    });
  });

  const canSystemPreview = () => { const v = state.content(); return !!v && resourceCanPreview(v); }, playback = () => state.content()?.kind === 'video' || state.content()?.kind === 'audio';
  const sheetMarkdown = () => !!sheetClose && state.content()?.kind === 'text' && markdown();
  const binary = () => state.content()?.kind === 'binary';
  const sheetAnchored = () => !!sheet.owner && (playback() || markdown() || binary());
  const mediaActionsDisabled = () => state.busy() || (sheetAnchored() && !sheet.ready());
  const runFenced = async (work: () => Promise<void>, onError: (cause: unknown) => void, onFinally?: () => void) => { const valid = fence.begin(); setState({ busy: true, error: '' }); try { await work(); } catch (cause) { if (valid() && active()) onError(cause); } finally { onFinally?.(); if (valid()) setState('busy', false); } };
  async function perform(action: string, owner?: ResourceHtmlDialog) {
    const content = state.content();
    if (!active() || state.busy() || !content || contentSource !== sourceKey()) return;
    const presenter = owner ? presentationKey(owner) : sheetAnchored() ? sheet.owner : undefined;
    if (owner ? (state.presenterReady() !== presenter || htmlController?.state().dialog?.generation !== owner.generation || !htmlController.state().dialog?.open) : (!!presenter && !sheet.ready())) return;
    void htmlController?.setPresentationPending(true);
    const contentKind = content.kind;
    const args = { lease: content.lease, action, ...(presenter ? { presentationOwner: presenter } : {}) };
    const downloading = contentKind === 'binary' && (action === 'save' || action === 'share');
    const unsubscribe: (() => void) | undefined = downloading ? host.on('resources.progress', payload => {
      if (stopProgress !== unsubscribe) return;
      const event = parseResourceProgressEvent(payload);
      if (event?.lease === args.lease) transfer.set(event.percent);
    }) : undefined;
    if (downloading) {
      stopProgress = unsubscribe;
      transfer.set(null);
      if (action === 'save') savedLease.set('');
    }
    await runFenced(() => (playback() || sheetMarkdown() || downloading ? native<{ completed?: boolean } | null>('resources.present', args, { timeout: 0 }) : native<{ completed?: boolean } | null>('resources.present', args)).then(res => {
      if (downloading && stopProgress === unsubscribe && action === 'save' && res?.completed && active()) savedLease.set(args.lease);
      if (action === 'save' && !platform.desktop && (contentKind === 'image' || contentKind === 'video') && res && res.completed === true && active()) {
        setState('speechNotice', { kind: 'success', title: t(contentKind === 'image' ? 'chat.image.actions.saveSuccess' : 'filesView.editor.saved') });
      }
    }), cause => {
      if (downloading && action === 'save') notifyError('filesView.toast.saveFailed');
      else if (downloading || playback() || sheetMarkdown()) notifyError();
      else setState('error', String(cause));
    }, () => {
      if (downloading && stopProgress === unsubscribe) clearProgress();
      void htmlController?.setPresentationPending(false);
    });
  }
  const previewHTML = (href?: string) => { const file = fs(); if (file && webPreview && active() && !state.busy()) void runFenced(() => webPreview.present({ directory: file.directory, ...(href === undefined ? { path: file.path } : { href }) }).then(() => {}), () => setState('error', t('mobile.files.error.readUnavailable'))); };
  async function openMarkdownMedia(media: { path: string } | NativeMediaSource) {
    if (!expectedHost || !active() || state.busy() || markdownMedia || (sheet.owner && !sheet.ready())) return;
    const pending: { requestId: string; lease?: string; closing?: Promise<unknown> } = { requestId: id() }, current = () => active() && markdownMedia === pending && !pending.closing;
    markdownMedia = pending; setState('busy', true);
    try {
      const result = await ('path' in media && !('kind' in media) ? readFile(media.path, pending.requestId) : native<ResourceContent>('resources.read', { source: media, expectedHost, requestId: pending.requestId })) as ResourceContent;
      if (!current()) { closeLease(result.lease, true); return; }
      pending.lease = result.lease;
      if (!['audio', 'video'].includes(result.kind) || !resourceCanPreview(result)) throw new Error('invalid_media');
      await native('resources.present', { lease: result.lease, action: 'preview', ...(sheet.owner ? { presentationOwner: sheet.owner } : {}) }, { timeout: 0 });
    } catch { if (current()) notifyError(); }
    finally { if (markdownMedia === pending) { await closeMarkdownMedia()?.catch(() => { if (active()) notifyError(); }); if (active() && !readID) setState('busy', false); } }
  }
  const chooseGUI = async () => { if (!active() || !gui || !usesGuiPreview() || state.busy()) return; try { if (state.guiState().preparing) { await gui.close(); if (active()) setState('guiResolution', 'bypassed'); } else await openGUI(true); } catch (cause) { if (alive()) setState({ guiResolution: 'failed', error: String(cause) }); } };
  async function back() { if (htmlController?.state().dialog) { await htmlController.back(); return; } try { await retire(); if (alive()) props.onClose?.(); } catch (cause) { if (alive()) setState('error', String(cause)); } }
  const copyText = (text: string) => { void Clipboard.writeText(text).catch(cause => setState('error', String(cause))); };

  const previewHeader = (controls: JSX.Element) => <View class="min-h-14 px-4 flex-row items-center gap-2">{props.onClose ? <ActionBtn testID="session-resource-back" label={t(fs() ? 'header.actions.backAria' : 'mobile.surface.closeAria')} icon={fs() ? 'arrow-left' : 'close'} size={18} onPress={() => { void back(); }} /> : null}<Text class="flex-1 min-w-0 text-foreground" style={titleStyle('uiHeader')}>{name()}</Text>{controls}{sheetClose ? <ActionBtn testID="session-resource-close" label={t('mobile.surface.closeAria')} icon="close" size={18} onPress={sheetClose} /> : null}</View>;
  const showGuiAction = () => usesGuiPreview() && (state.guiState().matched || (sheetClose ? state.guiState().failed && !html() : state.guiState().preparing || state.guiState().failed));
  const saved = () => binary() && savedLease() === state.content()?.lease;
  const saveShare = (disabled: () => boolean, owner?: ResourceHtmlDialog) => <>
    <ActionBtn testID={owner ? 'resource-html-save' : 'resource-save'} class={owner ? navigationIconActionClass('group') : undefined} disabled={disabled()} label={t(saved() ? 'filesView.editor.saved' : 'sessions.scheduledTasks.editor.actions.save')} icon={saved() ? 'check' : 'download'} onPress={() => { void perform('save', owner); }} />
    <ActionBtn testID={owner ? 'resource-html-share' : undefined} class={owner ? navigationIconActionClass('group') : undefined} disabled={disabled()} label={t('sessions.sidebar.session.menu.share')} icon="share-2" onPress={() => { void perform('share', owner); }} />
  </>;
  const actions = (owner?: ResourceHtmlDialog) => owner ? <View class="flex-row items-center gap-2">{saveShare(() => state.busy() || !state.content() || state.presenterReady() !== presentationKey(owner), owner)}</View>
    : <View testID="resource-inline-actions" class="flex-row shrink-0 items-center gap-2">
      <If when={!!speech && canReadAloud()}>{() => speech ? <NativeSpeechAction speech={speech} messageID={viewerOwner} text={markdownBody()} file buttonClass={sheetIconAction()} iconSize={18} current={canReadAloud} /> : null}</If>
      <If when={!sheetClose}><ActionBtn testID="resource-preview-refresh" disabled={state.busy()} label={t('mobile.files.refreshAria')} icon="refresh" onPress={() => void load()} /></If>
      <If when={showGuiAction()}><ActionBtn testID="resource-gui-preview" disabled={state.busy()} label={t(state.guiState().preparing ? 'filesView.editor.switchToEditMode' : 'filesView.editor.switchToPreviewMode')} icon={state.guiState().preparing ? 'file-code' : 'eye'} onPress={() => { void chooseGUI(); }} /></If>
      <If when={!!remote && /\.html?$/i.test(name())}><ActionBtn testID="resource-remote-html-preview" disabled={state.busy()} label={t('mobile.files.html.viewPreviewAria')} icon="eye" onPress={() => previewHTML()} /></If>
      <If when={!sheetClose && state.content()?.kind === 'text' && targetLine() === undefined && markdown()}><ActionBtn label={t(state.source() ? 'mobile.files.html.viewPreviewAria' : 'mobile.files.html.viewSourceAria')} icon={state.source() ? 'eye' : 'file-code'} onPress={() => setState('source', v => !v)} /></If>
      <If when={canSystemPreview() && (state.content()?.kind === 'svg' || state.content()?.kind === 'pdf')}><ActionBtn testID={state.content()?.kind === 'svg' ? 'resource-svg-preview' : 'resource-media-preview'} disabled={state.busy()} label={t(state.content()?.kind === 'svg' ? 'mobile.files.html.fullscreenAria' : 'mobile.files.html.viewPreviewAria')} icon={state.content()?.kind === 'svg' ? 'fullscreen' : 'eye'} onPress={() => void perform('preview')} /></If>
      <If when={state.content()?.kind === 'text' && !html()}><ActionBtn label={t('mobile.files.copyContentAria')} icon="file-copy" onPress={() => { if (active() && contentSource === sourceKey()) copyText(state.content()?.text || ''); }} /></If>
      <If when={!!fs() && (state.content()?.kind !== 'text' || html())}><ActionBtn label={t('mobile.files.copyPathAria')} icon="clipboard" onPress={() => { const f = fs(); if (f && active()) copyText(f.path); }} /></If>
      <If when={!!state.content() && !previewUnavailable() && (!sheetClose || state.content()?.kind !== 'text')}>{saveShare(mediaActionsDisabled)}</If>
      <If when={sheetMarkdown()}><ActionBtn testID="resource-markdown-save" disabled={mediaActionsDisabled()} label={t('sessions.scheduledTasks.editor.actions.save')} icon="download" onPress={() => { void perform('save'); }} /></If>
    </View>;

  const blockingReadError = () => !!state.error() && !state.busy() && !state.content();
  const status = () => <View>{state.error() && !blockingReadError() ? sheetClose ? <ActionBtn label={t('contextPanel.preview.actions.retry')} icon="refresh" onPress={() => void load()} /> : <Text class="text-destructive">{state.error()}</Text> : null}{usesGuiPreview() && state.guiState().failed && (!sheetClose || !state.content()) ? <Text class="text-muted-foreground">{t('guiPlugins.error')}</Text> : null}</View>;
  const renderSource = () => {
    const content = state.content();
    if (content?.kind !== 'text') return null;
    if (content.text === undefined) return <NativeFilePreviewUnavailable testID="resource-source-unavailable" message={t('mobile.files.error.readUnavailable')} />;
    return <If when={rich()} else={<ResourceSourceEditor value={state.content()?.text ?? ''} name={name()} targetLine={targetLine()} />}><View class="flex-1"><Scroll class="flex-1" contentClass="p-4" ref={speechFollow ? v => setState('speechScroll', v) : undefined} onScroll={speechFollow?.onScroll} onScrollDragStart={speechFollow?.pause} onTouchStartCapture={speechFollow?.onTouchStart} onTouchEndCapture={speechFollow?.onTouchEnd} onTouchCancelCapture={speechFollow?.onTouchEnd}>
    <NativeMessageText selectable links="report" current={active} styles={{ ...nativeCodeTextViewStyles(), ...nativeMarkdownTableStyles() }} markdown={markdownBody()} speech={speech} speechMessageID={viewerOwner} speechFollow={speechFollow}
      renderImage={img => {
        const file = fs();
        if (!file) return active() && contentSource === sourceKey() && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(img.src) ? <Image class="w-full h-64" src={img.src} /> : <Text>{t('mobile.files.error.readUnavailable')}</Text>;
        const p = resolveResourceImagePath(file.path, img.src, file.directory);
        if ((!sheetClose || remote) && p) return <ResourcePreview directory={file.directory} path={p} remote={remote} expectedHost={expectedHost} guiPreview={false} />;
        const url = p ? `file://${p.split('/').map(encodeURIComponent).join('/')}` : img.src.trim();
        return p || /^(?:https?:|data:image\/)/i.test(url) ? <NativeAttachmentCard file={{ url, filename: img.alt, mime: 'image/*' }} target={{ kind: 'session', directory: file.directory, id: file.sessionId ?? '', title: '' }} current={active} /> : <Text>{t('mobile.files.error.readUnavailable')}</Text>;
      }} onLinkPress={e => {
        const file = fs(); if (!file || !active()) return;
        const link = expectedHost ? nativeMarkdownLink(e.url, { kind: 'session', directory: resourceParent(file.path, resourcePath(file.directory)) ?? file.directory, title: '', id: file.sessionId ?? '', remote }, expectedHost.hostID, app.connection()?.url) : null;
        if (link?.kind === 'publicMedia' || link?.kind === 'inlineMedia' || link?.kind === 'remoteMedia') { void openMarkdownMedia(link); return; }
        if (link?.kind === 'file' && ['audio', 'video'].includes(resourceKind(link.path)) && resourceWithin(link.path, resourcePath(file.directory))) { if (file.onOpen) file.onOpen(link.path); else if (!remote) void openMarkdownMedia({ path: link.path }); return; }
        const p = resolveResourceLink(file.path, e.url, file.directory);
        if (p) file.onOpen?.(p); else if (resourceWebPreviewIntent({ directory: file.directory, href: e.url }).supported) previewHTML(e.url);
      }} /></Scroll><If when={!!speech && canReadAloud() && !!speechFollow?.visible()}><View class="absolute right-4 bottom-4">{speech && speechFollow ? <NativeSpeechFollowButton speech={speech} resume={speechFollow.resume} /> : null}</View></If></View></If>;
  };

  const previewUnavailable = () => { const v = state.content(); return !!v && contentSource === sourceKey() && !state.guiState().matched && !['text', 'svg', 'image'].includes(v.kind) && (v.kind === 'binary' || v.preview === 'unsupported'); };
  const rasterRenderer = computed(() => { const v = state.content(); return v?.kind === 'image' ? (fullscreen: boolean) => fullscreen ? <ResourceRasterPresentation config={{ lease: v.lease, expectedHost, active: active() && state.content()?.lease === v.lease }} /> : <Image class="w-full h-full" style={{ objectFit: 'contain' }} src={v.thumbnail} /> : undefined; });
  const renderRaster = () => { const v = state.content(), width = sheetClose ? Math.max(1, windowSize().width - 32) : undefined; return <NativeContentImage testID="resource-raster-thumbnail" src={v?.thumbnail ?? ''} label={name()} active={active() && contentSource === sourceKey()} current={active} width={v?.width} height={v?.height} frameWidth={width} frameHeight={width && v?.width && v.height ? width * v.height / v.width : undefined} renderImage={rasterRenderer()} save={v?.lease ? createNativeMediaSaver({ getLease: () => state.content()?.lease, label: name(), kind: 'image', getScope: () => expectedHost }) : undefined} saveKey={`${sourceKey()}\n${v?.lease ?? ''}`} retirementOwner={o => { imageViewer = o; }} />; };

  return <View class="flex-1">
    <If when={!state.inlineTicket() && !guiLoading()}>
      <NativeToast testID="resource-speech-toast" active={active()} message={state.speechNotice()} />
      <If when={sheetAnchored()}>{() => sheet.Anchor()}</If>
      <If when={!html()}>{previewHeader(actions())}{status()}{renderSource()}</If>
      <ResourceHtmlViewer inlineVisible={html()} input={htmlInput()} title={name()} sourceAvailable={state.content()?.text !== undefined} identifyMount={id} onBack={() => { void back(); }} controllerReady={v => { htmlController = v; }} renderInlineHeader={previewHeader} closePreview={async owner => { if (!webPreview) throw new Error('resource_web_scope_required'); await webPreview.closeOwner(owner); }} renderSource={renderSource} renderStatus={status} renderActions={actions}
        presentationAnchor={(owner, lc) => { const key = presentationKey(owner)!; return <ResourceHTMLPresentationAnchor config={{ owner: key, expectedHost }} closing={lc.closing} closeAttempt={lc.closeAttempt} style={{ position: 'absolute', width: 0, height: 0 }} accessible={false} onReady={e => { if (e.owner === key && htmlController?.state().dialog?.generation === owner.generation) setState('presenterReady', key); }} onOpened={e => { if (e.owner === key) lc.opened(); }} onClosed={e => { if (e.owner === key) lc.closed(); }} onCloseFailed={e => { if (e.owner === key) lc.failed(e.attempt); }} onFailed={() => setState('error', t('mobile.files.error.readUnavailable'))} />; }}
        renderPreview={mount => {
          const file = fs(), original = untracked(state.content);
          if (!file || !original || original.kind !== 'text') throw new Error('resource_html_content_required');
          const key = mount.presentation === 'fullScreen' ? presentationKey(htmlController?.state().dialog ?? undefined) : undefined;
          const config = Object.freeze({ owner: mount.owner, expectedHost, directory: file.directory, path: file.path, lease: original.lease, ...(key ? { presentationOwner: key } : {}) });
          return <ResourceHTMLView testID="resource-html-native" class="flex-1" config={config} onFailed={e => htmlController?.previewFailed(e.owner)} />;
        }} />
      {state.content()?.kind === 'image' ? (sheetClose ? <Scroll class="flex-1" contentClass="p-4">{renderRaster()}</Scroll> : renderRaster()) : null}
      {state.content()?.kind === 'svg' ? <View class="flex-1"><ResourceSVGImage testID="resource-svg-image" class="w-full h-64" config={{ lease: state.content()!.lease, expectedHost, active: active() && contentSource === sourceKey() }} /></View> : null}
      <If when={playback() && canSystemPreview()}><View class="flex-1 items-center justify-center"><Button testID="resource-media-preview" class={`size-14 rounded-full items-center justify-center bg-secondary ${mobilePressClass('icon')} disabled:opacity-40`} accessibilityLabel={t('mobile.files.media.playAria')} disabled={mediaActionsDisabled()} onPress={() => void perform('preview')}><Icon name="play" size={26} /></Button></View></If>
      <If when={blockingReadError()}><NativeFilePreviewUnavailable error testID="resource-preview-read-error" message={sheetClose ? t('mobile.files.error.readUnavailable') : state.error()} retry={sheetClose ? () => { void load(); } : undefined} /></If>
      {previewUnavailable() ? <View class="flex-1 items-center justify-center px-6 pb-8">
        <View class="w-full max-w-xs items-center">
          <Image testID="resource-preview-unavailable-artwork" accessible={false} src={fileNonPreviewableArtworkSource('download')} style={{ width: 148, height: 122 }} />
          <If when={transfer() !== undefined} else={<View class="w-full items-center">
            <Text testID="resource-preview-unavailable" class="mt-4 text-center text-muted-foreground" style={{ fontSize: 14, lineHeight: 20 }}>{t('filesView.binary.mobileDescription')}</Text>
            <If when={typeof state.content()?.size === 'number' && state.content()!.size! > 0}>
              <Text class="mt-1.5 text-center text-muted-foreground" style={{ fontSize: 12, lineHeight: 16, opacity: 0.72 }}>{formatFileSize(state.content()!.size!)}</Text>
            </If>
            <Button testID="resource-save" class={`relative mt-5 flex-row items-center justify-center gap-2 rounded-full overflow-hidden ${mobilePressClass('control')} disabled:opacity-40`} style={{ minHeight: 42, paddingHorizontal: 22 }} disabled={mediaActionsDisabled()} accessibilityLabel={t(saved() ? 'filesView.editor.saved' : 'filesView.binary.downloadFile')} onPress={() => { void perform('save'); }}>
              <View class="absolute inset-0 rounded-full" style={{ backgroundColor: token('foreground'), opacity: 0.14, pointerEvents: 'none' }} />
              <Icon name={saved() ? 'check' : 'download'} size={16} color={token('foreground')} />
              <Text class="font-medium text-foreground" style={{ fontSize: 14, lineHeight: 20 }}>{t(saved() ? 'filesView.editor.saved' : 'filesView.binary.downloadFile')}</Text>
            </Button>
          </View>}>
            <View testID="resource-binary-progress" class="mt-5 w-full items-center gap-2">
              <View class={transfer() === null && !reduceMotion() ? 'animate-spin' : undefined}>
                <Canvas accessible={false} style={{ width: 36, height: 36 }} draw={cx => {
                  const percent = transfer() ?? 25, start = -Math.PI / 2;
                  cx.strokeStyle = token('foreground');
                  cx.lineWidth = 3.75;
                  cx.lineCap = 'round';
                  cx.globalAlpha = 0.25;
                  cx.beginPath();
                  cx.arc(18, 18, 13.5, 0, 2 * Math.PI);
                  cx.stroke();
                  cx.globalAlpha = 1;
                  if (percent === 0) return;
                  cx.beginPath();
                  cx.arc(18, 18, 13.5, start, start + 2 * Math.PI * percent / 100);
                  cx.stroke();
                }} />
              </View>
              <Text class="w-full text-center text-foreground" style={{ fontVariant: ['tabular-nums'] }}>{transfer() == null ? t('filesView.state.loading') : `${transfer()}%`}</Text>
            </View>
          </If>
        </View>
      </View> : null}
    </If>
    <If when={!!state.inlineTicket() || guiLoading()}>
      <Each of={state.inlineTicket() ? [state.inlineTicket()!] : []}>{ticket => <GuiPreviewContent testID="resource-gui-inline" ticket={ticket()} class="flex-1" />}</Each>
      <If when={!state.inlineTicket()}>{previewHeader(null)}<GuiAppsLoading testID="resource-gui-loading" label={t('guiPlugins.preview.loadingTitle')} /></If>
    </If>
  </View>;
}

function ResourceSourceEditor(props: { value: string; name: string; targetLine?: number }) {
  const codeStyle = computed(() => nativeChatTextStyle('code')), target = computed(() => { const line = props.targetLine; if (line !== undefined && Number.isSafeInteger(line) && line >= 1 && line <= props.value.length + 1 && props.value.split(/\r\n?|\n/, line).length === line) return { line: line - 1, column: 0 }; });
  let editor: EditorRef | undefined, revealedLine: number | undefined;
  return <>
    <NativeToast testID="resource-target-line-toast" message={props.targetLine !== undefined && !target() ? { kind: 'info', title: t('diffView.actions.openFileAtFirstChangedLine') } : null} />
    <Editor testID="resource-source-editor" class="flex-1 bg-background" ref={v => { editor = v; }} onScroll={props.targetLine === undefined ? undefined : ({ size }: Parameters<NonNullable<EditorProps['onScroll']>>[0]) => { const pos = target(); if (editor && pos && pos.line !== revealedLine && size.height > 0 && size.width > 0) { revealedLine = pos.line; editor.revealPosition(pos, true); } }} value={props.value} language={props.name} readOnly lineNumbers softWrap decorations={target() ? [{ range: { start: target()!, end: target()! }, lineClass: 'bg-accent' }] : []} folding={false} activeLine={false} indentGuides={false} completion={false} scrollBeyondLastLine={false} fontFamily={codeStyle().fontFamily} fontSize={codeStyle().fontSize} lineHeight={20 * codeStyle().fontSize / 13} classes={{ content: 'p-0', gutter: 'py-0', lineNumber: 'text-muted-foreground' }} accessibilityLabel={props.name} />
  </>;
}

function resolveRelativePath(base: string, raw: string, root: string, lenient: boolean): string | null {
  const href = lenient ? raw.trim().split(/[?#]/, 1)[0] : raw;
  if (!href || (lenient ? /^[a-z][a-z\d+.-]*:|^[/\\]{2}/i : /^[a-z][a-z\d+.-]*:|^\/\/|^#/i).test(href)) return null;
  let filename = href;
  try { filename = decodeURIComponent(href); } catch { if (!lenient) return null; }
  try { const path = resourcePath((lenient ? /^[/\\]/ : /^\//).test(filename) ? filename : base.slice(0, base.lastIndexOf('/') + 1) + filename); return resourceWithin(path, resourcePath(root)) ? path : null; } catch { return null; }
}
export const resolveResourceLink = (base: string, href: string, root: string): string | null => resolveRelativePath(base, href, root, false);
const resolveResourceImagePath = (base: string, source: string, root: string): string | null => resolveRelativePath(base, source, root, true);
