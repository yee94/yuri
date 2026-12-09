import { cleanup, computed, effect, platform, Text, View, untracked, windowSize } from 'nsh';
import { Button } from 'nsh/base';
import { createActive, createStore } from './kit';
import { Icon } from './Icon';
import { NativeFileTypeIcon } from './file-type-icon';
import { nativeAttachmentAudio, nativeAttachmentImage, nativeAttachmentName, nativeAttachmentSource, nativeAttachmentVideo } from './attachment-presentation';
import { NativeContentImage, type NativeMessageImageGallery } from './native-image-preview';
import { createNativeMediaSaver } from './native-media-save';
import { ResourceRasterPresentation } from './resource-raster-presentation';
import { ResourceSVGImage } from './resource-svg';
import { bindContactAttachmentRead, bindResourceRead, scheduleResourceRead } from './resources-request';
import type { ResourceContent } from './resources-model';
import { app } from './state';
import { native } from './runtime';
import { sameRuntimeScope, runtimeScopeFrom } from './runtime-scope';
import { id, type ChatTarget, type Row } from './model';
import { t } from './i18n';

type AttachmentCardProps = {
  file: Row; target: ChatTarget; current: () => boolean; compact?: boolean; messageThumbnail?: boolean; stagedAttachmentPreview?: boolean;
  messageGallery?: NativeMessageImageGallery; galleryKey?: string; galleryOrder?: number; onOpen?: () => void; onRemove?: () => void; removeDisabled?: boolean; removeTestID?: string;
};
const releaseLease = (lease: string) => { void native('resources.close', { lease }).catch(() => {}).then(() => native('resources.release', { lease })).catch(() => {}); };

/** A renewed native authority retires the old leaf before a new read can start. */
export function NativeAttachmentCard(props: AttachmentCardProps) {
  const authority = computed(() => { const r = props.target.remote; return JSON.stringify(r ? ['remote', r.hubId, r.hostId, r.instanceId, app.runtimeScope()] : ['local', app.runtimeScope()]); });
  return <Each of={[authority()]}>{key => <AttachmentCardOwner file={props.file} target={props.target} current={() => authority() === key() && props.current()} compact={props.compact} messageThumbnail={props.messageThumbnail} stagedAttachmentPreview={props.stagedAttachmentPreview} messageGallery={props.messageGallery} galleryKey={props.galleryKey} galleryOrder={props.galleryOrder} onOpen={props.onOpen} onRemove={props.onRemove} removeDisabled={props.removeDisabled} removeTestID={props.removeTestID} />}</Each>;
}

/** One mounted source owns its exact read and lease. No file bytes or credentials enter URLs. */
function AttachmentCardOwner(props: AttachmentCardProps) {
  const scope = runtimeScopeFrom(app.runtimeScope());
  const source = computed(() => nativeAttachmentSource(props.file, props.target, scope?.hostID ?? '', app.connection()?.url, !!props.compact || !!props.stagedAttachmentPreview));
  const sourceKey = () => { const s = source(); return s.kind === 'contact' ? JSON.stringify([s.kind, s.file.attachmentID, s.file.sha256, s.file.generation]) : s.kind === 'direct' ? s.src : s.kind === 'file' ? s.path : s.kind === 'local' ? s.uri : null; };
  const image = () => nativeAttachmentImage(props.file), video = () => !image() && nativeAttachmentVideo(props.file), audio = () => !image() && !video() && nativeAttachmentAudio(props.file), cropped = () => props.compact || props.messageThumbnail, contact = () => props.target.kind === 'assistant' && !props.compact;
  const name = () => nativeAttachmentName(props.file) || t(contact() ? (image() ? 'assistants.contact.attachment.image' : 'assistants.contact.attachment.file') : 'chat.chatInput.fileFallback');
  const [state, setState] = createStore({ content: null as ResourceContent | null, error: false, loading: false, localPreview: '' });
  const active = createActive(() => props.current() && (!!props.target.remote || sameRuntimeScope(scope, app.runtimeScope())));
  const canOpen = () => active() && !!props.onOpen && (props.target.remote ? ['remoteMedia', 'inlineMedia'].includes(source().kind) : source().kind !== 'local');

  let revision = 0, requestID: string | undefined, held: string | undefined, readKey: ReturnType<typeof sourceKey> | undefined, wasVisible = false;
  const clear = () => { revision++; if (requestID) void native('resources.cancel', { requestId: requestID }).catch(() => {}); if (held) releaseLease(held); requestID = held = undefined; setState({ content: null, localPreview: '', loading: false }); };
  async function load() {
    if (!active() || !image() || state.loading()) return;
    const s = source();
    if (s.kind !== 'local' && s.kind !== 'contact' && s.kind !== 'file') { if (s.kind === 'unavailable') setState('error', true); return; }
    if (!scope || (props.target.remote && s.kind !== 'local')) { setState('error', true); return; }
    const token = ++revision, key = sourceKey(), current = () => token === revision && active() && sourceKey() === key;
    setState({ loading: true, error: false });
    try {
      if (s.kind === 'local') { const preview = await scheduleResourceRead(current, () => native<string>('runtime.previewStagedAttachment', { uri: s.uri, expectedHost: scope })); if (current()) setState(typeof preview === 'string' && preview ? { localPreview: preview } : { error: true }); return; }
      const next = await scheduleResourceRead(current, () => { requestID = id(); return (s.kind === 'contact' ? bindContactAttachmentRead(scope, native)(s.file, requestID) : bindResourceRead(scope, native)(s.path, requestID)) as Promise<ResourceContent>; });
      if (!current()) { releaseLease(next.lease); return; }
      if ((next.kind !== 'svg' && (next.kind !== 'image' || !next.thumbnail)) || (platform.desktop && next.kind === 'svg' && !next.thumbnail)) { releaseLease(next.lease); setState('error', true); return; }
      const previous = held; held = next.lease; setState('content', next); if (previous) releaseLease(previous);
    } catch { if (current()) setState('error', true); }
    finally { if (current()) { requestID = undefined; setState('loading', false); } }
  }
  effect(() => { const key = sourceKey(), visible = active() && image(); untracked(() => { if (readKey !== key || wasVisible !== visible) { readKey = key; wasVisible = visible; clear(); setState('error', false); if (visible && source().kind !== 'direct') void load(); } }); });
  cleanup(clear);

  const src = computed(() => { if (!active()) return ''; const s = source(); if (s.kind === 'direct') return s.src; if (s.kind === 'local') return state.localPreview(); const v = props.target.remote ? null : state.content(); return v?.kind === 'svg' ? (platform.desktop ? v.thumbnail ?? '' : `resource:${v.lease}`) : v?.thumbnail ?? ''; });
  const renderImage = computed(() => {
    if (platform.desktop) return undefined;
    const v = state.content();
    if (props.target.remote || !v || !scope || (v.kind !== 'svg' && (v.kind !== 'image' || !v.thumbnail))) return undefined;
    const valid = () => active() && state.content()?.lease === v.lease;
    return () => v.kind === 'svg' ? <ResourceSVGImage class="w-full h-full" config={{ lease: v.lease, expectedHost: scope, active: valid() }} /> : <ResourceRasterPresentation thumbnail={v.thumbnail} config={{ lease: v.lease, expectedHost: scope, active: valid() }} />;
  });

  const imageSaver = () => {
    const s = source();
    if (s.kind === 'unavailable' || s.kind === 'local') return undefined;
    return createNativeMediaSaver({
      getLease: () => state.content()?.lease,
      source: s,
      directSrc: s.kind === 'direct' ? s.src : undefined,
      label: name(),
      kind: 'image',
      getScope: () => scope ?? app.runtimeScope(),
    });
  };
  return <View testID="native-attachment" focusable={platform.desktop && props.onRemove ? false : undefined} class={cropped() ? 'max-w-full' : 'w-full min-w-0'}>
    <If when={image() && !(props.target.remote && source().kind === 'unavailable')} else={
      <Button testID="attachment-file-open" disabled={!canOpen()} onPress={() => { if (canOpen()) props.onOpen?.(); }} class={props.messageThumbnail ? 'min-h-0 flex-row items-center gap-1.5 px-2.5 py-1 rounded-lg border border-border/30 bg-muted/30' : `flex-row items-center gap-2.5 px-3 py-2 rounded-xl bg-secondary${platform.desktop && props.onRemove ? ' pr-8' : ''}`} style={contact() ? { borderRadius: 20, paddingHorizontal: 14, paddingVertical: 10, gap: 10 } : undefined}>
        <If when={video() || audio()} else={<NativeFileTypeIcon path={name()} isDirectory={props.file.mime === 'application/x-directory'} size={props.messageThumbnail ? 14 : 16} />}>
          <View class="items-center justify-center rounded-md bg-foreground/10" style={{ width: props.messageThumbnail ? 20 : 24, height: props.messageThumbnail ? 20 : 24 }}>
            <Icon name={audio() ? 'file-music' : 'play'} size={props.messageThumbnail ? 11 : 13} />
          </View>
        </If>
        <Text class="text-sm text-foreground" style={{ ...(props.messageThumbnail ? { maxWidth: 140 } : {}), flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{name()}</Text>
      </Button>}>
      <View style={{ maxWidth: '100%', alignSelf: 'flex-start' }}>
        <NativeContentImage testID="attachment-image" src={src()} label={name()} active={active()} current={active} compact={cropped()} messageGallery={props.messageGallery} galleryKey={props.galleryKey} galleryOrder={props.galleryOrder} galleryEligible={active() && source().kind !== 'unavailable' && source().kind !== 'local'} hidePendingIcon={!props.compact} radius={props.messageThumbnail ? 10 : contact() ? 18 : undefined} thumbnailPosition={cropped() || state.content()?.kind === 'svg' ? 'center' : 'left'} frameClass={props.messageThumbnail ? 'border border-border/40 bg-muted/10' : undefined} width={state.content()?.width ?? (typeof props.file.width === 'number' ? props.file.width : undefined)} height={state.content()?.height ?? (typeof props.file.height === 'number' ? props.file.height : undefined)} frameWidth={props.messageThumbnail ? 96 : props.compact ? 64 : windowSize().width} frameHeight={props.messageThumbnail ? 96 : props.compact ? 64 : 160} showLoadingPlaceholder={!props.compact && !state.error() && (source().kind === 'direct' || (!props.target.remote && ['file', 'contact', 'local'].includes(source().kind)))} renderImageInThumbnail={!platform.desktop && state.content()?.kind === 'svg'} renderImage={renderImage()} save={imageSaver()} saveKey={`${scope?.hostID ?? ''}\n${sourceKey() ?? name()}`} />
        <If when={state.error()}>
          <If
            when={platform.desktop}
            else={() => (
              <View class="absolute inset-0 items-center justify-center"><Button testID="attachment-preview-retry" class="min-h-9 px-2" onPress={() => { void load(); }}><Text class="text-xs text-destructive" style={{ textAlign: 'center' }}>{props.compact ? t('chat.questionDelegate.retry') : `${t('mobile.files.error.readUnavailable')} · ${t('chat.questionDelegate.retry')}`}</Text></Button></View>
            )}
          >
            <View class="absolute inset-0 items-center justify-center">
              <View class="flex-row items-center gap-2 rounded-lg border border-border/50 bg-muted/40 px-3 py-2">
                <Icon name="file-image" size={14} />
                <If when={!props.compact}><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{t('chat.fileAttachment.image.loadFailed')}</Text></If>
                <Button testID="attachment-preview-retry" class="min-h-6 px-2 rounded-md bg-secondary" onPress={() => { void load(); }}>
                  <Text class="text-xs text-foreground">{t('chat.questionDelegate.retry')}</Text>
                </Button>
              </View>
            </View>
          </If>
        </If>
      </View>
    </If>
    <If when={!!props.onRemove}><Button testID={props.removeTestID} disabled={props.removeDisabled || !active()} class={platform.desktop ? 'absolute top-1 right-1 w-5 h-5 rounded-full bg-secondary/95 items-center justify-center' : 'absolute top-0 right-0 min-w-8 min-h-8 rounded-full bg-secondary items-center justify-center'} accessibilityLabel={t('chat.fileAttachment.actions.removeNamed', { name: name() })} onPress={() => { if (active() && !props.removeDisabled) props.onRemove?.(); }}><Icon name="close" size={platform.desktop ? 11 : 14} /></Button></If>
  </View>;
}
