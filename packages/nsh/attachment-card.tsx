import { cleanup, computed, effect, lifecycle, platform, signal, Text, View, untracked, windowSize } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { NativeFileTypeIcon } from './file-type-icon';
import { nativeAttachmentImage, nativeAttachmentName, nativeAttachmentSource } from './attachment-presentation';
import { NativeContentImage, type NativeMessageImageGallery } from './native-image-preview';
import { ResourceRasterPresentation } from './resource-raster-presentation';
import { ResourceSVGImage } from './resource-svg';
import { bindContactAttachmentRead, bindResourceRead, scheduleResourceRead } from './resources-request';
import type { ResourceContent } from './resources-model';
import { app } from './state';
import { native } from './runtime';
import { sameRuntimeScope, runtimeScopeFrom } from './runtime-scope';
import { id, type ChatTarget, type Row } from './model';
import { t } from './i18n';

type AttachmentCardProps = { file: Row; target: ChatTarget; current: () => boolean; compact?: boolean; messageThumbnail?: boolean; messageGallery?: NativeMessageImageGallery; galleryOrder?: number; onOpen?: () => void; onRemove?: () => void; removeDisabled?: boolean; removeTestID?: string };

/** A renewed native authority retires the old leaf before a new read can start. */
export function NativeAttachmentCard(props: AttachmentCardProps) {
  const authority = computed(() => {
    const remote = props.target.remote;
    return remote ? JSON.stringify(['remote', remote.hubId, remote.hostId, remote.instanceId, app.runtimeScope()]) : JSON.stringify(['local', app.runtimeScope()]);
  });
  return <Each of={[authority()]}>{key => <AttachmentCardOwner file={props.file} target={props.target} current={() => authority() === key() && props.current()}
    compact={props.compact} messageThumbnail={props.messageThumbnail} messageGallery={props.messageGallery} galleryOrder={props.galleryOrder} onOpen={props.onOpen} onRemove={props.onRemove} removeDisabled={props.removeDisabled} removeTestID={props.removeTestID} />}</Each>;
}

/** One mounted source owns its exact read and lease. No file bytes or credentials enter URLs. */
function AttachmentCardOwner(props: AttachmentCardProps) {
  const scope = runtimeScopeFrom(app.runtimeScope());
  const source = computed(() => nativeAttachmentSource(props.file, props.target, scope?.hostID ?? '', app.connection()?.url, !!props.compact));
  const sourceKey = () => {
    const input = source();
    if (input.kind === 'contact') return JSON.stringify([input.kind, input.file.attachmentID, input.file.sha256, input.file.generation]);
    return input.kind === 'direct' ? input.src : input.kind === 'file' ? input.path : input.kind === 'local' ? input.uri : null;
  };
  const image = () => nativeAttachmentImage(props.file);
  const cropped = () => props.compact || props.messageThumbnail;
  const contact = () => props.target.kind === 'assistant' && !props.compact;
  const name = () => nativeAttachmentName(props.file) || t(contact() ? image() ? 'assistants.contact.attachment.image' : 'assistants.contact.attachment.file' : 'chat.chatInput.fileFallback');
  const content = signal<ResourceContent | null>(null), error = signal(false), loading = signal(false);
  const showLoadingPlaceholder = () => {
    if (props.compact || error()) return false;
    const kind = source().kind;
    return kind === 'direct' || (!props.target.remote && (kind === 'file' || kind === 'contact'));
  };
  const localPreview = signal('');
  let revision = 0, alive = true, requestID: string | undefined, held: string | undefined;
  const active = () => alive && props.current() && lifecycle() === 'active'
    && (!!props.target.remote || sameRuntimeScope(scope, app.runtimeScope()));
  const canOpen = () => {
    const kind = source().kind;
    return active() && !!props.onOpen && (props.target.remote ? kind === 'remoteMedia' || kind === 'inlineMedia' : kind !== 'local');
  };
  function release(lease: string) { void native('resources.close', { lease }).catch(() => {}).then(() => native('resources.release', { lease })).catch(() => {}); }
  function clear() {
    revision++;
    if (requestID) void native('resources.cancel', { requestId: requestID }).catch(() => {});
    requestID = undefined;
    if (held) release(held);
    held = undefined; content.set(null); localPreview.set(''); loading.set(false);
  }
  async function load() {
    if (!active() || !image() || loading()) return;
    const input = source();
    if (input.kind === 'direct') return;
    if (input.kind === 'unavailable') { error.set(true); return; }
    if (input.kind === 'publicMedia' || input.kind === 'inlineMedia' || input.kind === 'remoteMedia') return;
    if (input.kind !== 'local' && props.target.remote) return;
    const ticket = ++revision, requestId = id();
    const current = () => active() && ticket === revision;
    loading.set(true); error.set(false);
    try {
      if (input.kind === 'local') {
        if (!scope || !sameRuntimeScope(scope, app.runtimeScope())) throw new Error('scope_required');
        const thumbnail = await scheduleResourceRead(current, () => native<string>('runtime.previewStagedAttachment', { uri: input.uri, expectedHost: scope }));
        if (current()) localPreview.set(thumbnail);
        return;
      }
      requestID = requestId;
      const next = await scheduleResourceRead(current, async () => (input.kind === 'contact'
        ? bindContactAttachmentRead(scope, native)(input.file, requestId)
        : bindResourceRead(scope, native)(input.path, requestId))) as ResourceContent;
      if (!current()) { release(next.lease); return; }
      if (held) release(held);
      held = next.lease; content.set(next);
      if (next.kind !== 'svg' && (next.kind !== 'image' || !next.thumbnail)) error.set(true);
    } catch { if (current()) error.set(true); }
    finally { if (current()) { requestID = undefined; loading.set(false); } }
  }
  let readKey: ReturnType<typeof sourceKey> | undefined, wasVisible = false;
  effect(() => {
    const key = sourceKey(), visible = active() && image();
    untracked(() => {
      if (readKey === key && wasVisible === visible) return;
      readKey = key;
      wasVisible = visible;
      clear(); error.set(false);
      if (visible && source().kind !== 'direct') void load();
    });
  });
  cleanup(() => { alive = false; clear(); });
  const src = () => {
    if (!active()) return '';
    const input = source();
    if (input.kind === 'direct') return input.src;
    if (input.kind === 'local') return localPreview();
    if (props.target.remote) return '';
    const value = content();
    return value?.kind === 'svg' ? `resource:${value.lease}` : value?.thumbnail ?? '';
  };
  const renderImage = computed(() => {
    const value = content();
    if (props.target.remote || !value || !scope || (value.kind !== 'svg' && (value.kind !== 'image' || !value.thumbnail))) return undefined;
    const valid = () => active() && content()?.lease === value.lease;
    return () => value.kind === 'svg'
      ? <ResourceSVGImage class="w-full h-full" config={{ lease: value.lease, expectedHost: scope, active: valid() }} />
      : <ResourceRasterPresentation thumbnail={value.thumbnail} config={{ lease: value.lease, expectedHost: scope, active: valid() }} />;
  });
  return <View testID="native-attachment" focusable={platform.desktop && props.onRemove ? false : undefined} class={cropped() ? 'max-w-full' : 'w-full min-w-0'}>
    <If when={image() && !(props.target.remote && source().kind === 'unavailable')} else={<Button testID="attachment-file-open" class={props.messageThumbnail ? 'min-h-0 flex-row items-center gap-1 px-2 py-0.5 rounded-lg border border-border/30 bg-muted/30' : 'flex-row items-center gap-2 px-3 py-2 rounded-xl bg-secondary'} style={contact() ? { borderRadius: 20, paddingHorizontal: 14, paddingVertical: 10, gap: 10 } : undefined} disabled={!canOpen()} onPress={() => { if (canOpen()) props.onOpen?.(); }}>
      <NativeFileTypeIcon path={name()} isDirectory={props.file.mime === 'application/x-directory'} size={props.messageThumbnail ? 14 : 16} /><Text class="text-sm text-foreground" style={{ ...(props.messageThumbnail ? { maxWidth: 140 } : {}), flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>{name()}</Text>
    </Button>}>
      <View style={{ maxWidth: '100%', alignSelf: 'flex-start' }}>
      <NativeContentImage testID="attachment-image" src={src()} label={name()} active={active()} current={active} compact={cropped()}
        messageGallery={props.messageGallery} galleryOrder={props.galleryOrder}
        galleryEligible={active() && source().kind !== 'unavailable'} hidePendingIcon={!props.compact}
        radius={props.messageThumbnail ? 10 : contact() ? 18 : undefined} thumbnailPosition={cropped() || content()?.kind === 'svg' ? 'center' : 'left'}
        frameClass={props.messageThumbnail ? 'border border-border/40 bg-muted/10' : undefined}
        width={content()?.width ?? (typeof props.file.width === 'number' ? props.file.width : undefined)}
        height={content()?.height ?? (typeof props.file.height === 'number' ? props.file.height : undefined)}
        frameWidth={props.messageThumbnail ? 96 : props.compact ? 64 : windowSize().width} frameHeight={props.messageThumbnail ? 96 : props.compact ? 64 : 160}
        showLoadingPlaceholder={showLoadingPlaceholder()} renderImageInThumbnail={content()?.kind === 'svg'} renderImage={renderImage()} />
      <If when={props.compact && loading()}><View class="absolute inset-0 items-center justify-center" style={{ pointerEvents: 'none' }}><Text class="text-xs text-muted-foreground">{t('common.loading')}</Text></View></If>
      <If when={error()}><View class="absolute inset-0 items-center justify-center"><Button testID="attachment-preview-retry" class="min-h-9 px-2" onPress={() => { void load(); }}><Text class="text-xs text-destructive" style={{ textAlign: 'center' }}>{props.compact ? t('chat.questionDelegate.retry') : `${t('mobile.files.error.readUnavailable')} · ${t('chat.questionDelegate.retry')}`}</Text></Button></View></If>
      </View>
    </If>
    <If when={!!props.onRemove}><Button testID={props.removeTestID} disabled={props.removeDisabled || !active()} class="absolute top-0 right-0 min-w-8 min-h-8 rounded-full bg-secondary items-center justify-center" accessibilityLabel={t('chat.fileAttachment.actions.removeNamed', { name: name() })} onPress={() => { if (active() && !props.removeDisabled) props.onRemove?.(); }}><Icon name="close" size={14} /></Button></If>
  </View>;
}
