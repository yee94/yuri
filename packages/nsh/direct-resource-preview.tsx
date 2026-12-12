import { cleanup, computed, effect, Image, reduceMotion, untracked, View } from 'nsh';
import { createActive, createStore } from './kit';
import type { NativeMediaSource } from './attachment-presentation';
import { Icon } from './Icon';
import { t } from './i18n';
import { id } from './model';
import { NativeImagePreview, type NativeImagePreviewItem } from './native-image-preview';
import { createNativeMediaSaver } from './native-media-save';
import { ResourceRasterPresentation } from './resource-raster-presentation';
import type { ResourceRetirementOwner } from './resource-retirement';
import { directResourcePreviewKind, resourceCanPreview, resourceName, resourcePath, type DirectResourcePreviewKind, type ResourceContent } from './resources-model';
import { bindResourceRead } from './resources-request';
import { native, type RemoteRuntimeTarget } from './runtime';
import { runtimeScopeFrom, sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { app, epoch } from './state';

export type DirectResourceSource = { kind: 'file'; directory: string; path: string; remote?: RemoteRuntimeTarget } | { kind: 'media'; media: NativeMediaSource };
export type DirectResourcePreviewProps = DirectResourceSource & {
  expectedHost?: RuntimeScope | null; active?: boolean;
  /** iOS only: anchor owner when presenting native media over an already-open modal sheet. */
  presentationOwner?: string; presentationReady?: () => boolean; retirementOwner?: (owner: ResourceRetirementOwner) => void; onClose: () => void;
  /** Invoked only when native reports an unsupported media codec so the caller can show Save/Share fallback. */
  onFallback?: () => void; onError?: (message: string) => void;
};
const closeAndRelease = async (lease: string) => { await native('resources.close', { lease }).catch(() => {}); await native('resources.release', { lease }).catch(() => {}); };

/**
 * Direct fullscreen preview for images (`NativeImagePreview`) and audio/video (`resources.present`),
 * bypassing the intermediate file sheet while preserving Host-scope fencing and lease retirement.
 */
export function DirectResourcePreview(props: DirectResourcePreviewProps) {
  const expectedHost = runtimeScopeFrom(props.expectedHost === undefined ? app.runtimeScope() : props.expectedHost), generation = epoch();
  const mode: DirectResourcePreviewKind = props.kind === 'media' ? 'media' : directResourcePreviewKind(props.path) ?? 'media';
  const name = props.kind === 'media' ? props.media.name : resourceName(props.path), alive = createActive(undefined, false);
  const sourceKey = props.kind === 'media' ? JSON.stringify(['direct-media', props.media.kind, props.media.name]) : JSON.stringify(['direct-file', resourcePath(props.path), props.remote?.hostId ?? '']);
  let finished = false;
  const finish = (cb?: () => void) => { if (!finished && alive()) { finished = true; cb?.(); } };

  if (!expectedHost || !sameRuntimeScope(expectedHost, app.runtimeScope())) {
    props.retirementOwner?.({ retire: async () => {} });
    queueMicrotask(() => { if (alive()) { props.onError?.(t('mobile.files.error.readUnavailable')); finish(props.onClose); } });
    return null;
  }

  const scope = expectedHost, readFile = props.kind === 'file' ? bindResourceRead(scope, native, props.remote ? { target: props.remote, directory: props.directory } : undefined) : undefined;
  const [state, setState] = createStore({ retired: false, viewerOpen: true, content: null as ResourceContent | null, failed: false });
  let readAuthority = true, retired = false, started = false, viewerClosed = false, retirement: Promise<void> | undefined, readID: string | undefined, cleanupLease: string | undefined;
  const viewerCloseWaiters: Array<() => void> = [], resolveWaiters = () => { for (const r of viewerCloseWaiters.splice(0)) r(); };
  const active = createActive(() => readAuthority && !state.retired() && generation === epoch() && sameRuntimeScope(scope, app.runtimeScope()) && props.active !== false);

  function retire(): Promise<void> {
    if (retired) return Promise.resolve();
    if (retirement) return retirement;
    readAuthority = false;
    if (alive()) setState(mode === 'image' ? { retired: true, viewerOpen: false } : { retired: true });
    const pendingRead = readID; readID = undefined;
    return retirement = Promise.resolve().then(async () => {
      if (pendingRead) await native('resources.cancel', { requestId: pendingRead }).catch(() => {});
      if (mode === 'image' && !viewerClosed && alive()) await new Promise<void>(r => { viewerCloseWaiters.push(r); });
      const lease = cleanupLease;
      if (lease) { await native('resources.close', { lease }); await native('resources.release', { lease }); }
      cleanupLease = undefined; retired = true;
    }).finally(() => { retirement = undefined; });
  }
  props.retirementOwner?.({ retire });
  cleanup(() => { resolveWaiters(); void retire().catch(() => {}); });

  async function readNext(): Promise<ResourceContent> {
    const requestId = id(); readID = requestId;
    try { return await (props.kind === 'media' ? native<ResourceContent>('resources.read', { source: props.media, requestId, expectedHost: scope }) : readFile!(props.path, requestId)) as ResourceContent; }
    finally { if (readID === requestId) readID = undefined; }
  }

  if (mode === 'image') {
    effect(() => {
      if (!active() || started) return;
      untracked(() => {
        started = true;
        if (props.kind !== 'file' || !readFile) return;
        void readNext().then(next => {
          if (!active() || viewerClosed) { void native('resources.release', { lease: next.lease }).catch(() => {}); return; }
          if (next.kind !== 'image') { void closeAndRelease(next.lease); setState('failed', true); return; }
          cleanupLease = next.lease; setState('content', next);
        }, () => { if (active() && !viewerClosed) setState('failed', true); });
      });
    });
    const previewItem = computed<NativeImagePreviewItem>(() => {
      const v = state.content();
      if (v?.kind === 'image') return { src: v.thumbnail ?? '', label: name, intrinsicSize: v.width && v.height ? { width: v.width, height: v.height } : undefined, save: createNativeMediaSaver({ getLease: () => state.content()?.lease, label: name, kind: 'image', getScope: () => scope }), saveKey: `${sourceKey}\n${v.lease}`, renderImage: fs => fs ? <ResourceRasterPresentation thumbnail={v.thumbnail} config={{ lease: v.lease, expectedHost: scope, active: active() && state.content()?.lease === v.lease }} /> : <Image class="w-full h-full" style={{ objectFit: 'contain' }} src={v.thumbnail ?? ''} /> };
      return state.failed() ? { src: '', label: name } : { src: '', label: name, renderImage: () => <View testID="direct-image-loading" class="flex-1 items-center justify-center"><View class={active() && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" size={24} color="#ffffff" /></View></View> };
    });
    return <NativeImagePreview open={state.viewerOpen()} items={[previewItem()]} active={active()} current={active} identity={sourceKey} onOpenChange={open => { if (!open) setState('viewerOpen', false); }} onClosed={() => { viewerClosed = true; resolveWaiters(); void retire().catch(() => {}).finally(() => finish(props.onClose)); }} />;
  }

  async function openMedia() {
    let fallback = false, failed = false;
    try {
      const result = await readNext();
      if (!active()) { await closeAndRelease(result.lease); return; }
      cleanupLease = result.lease;
      if (!['video', 'audio'].includes(result.kind) || !resourceCanPreview(result)) { if (props.onFallback) fallback = true; else failed = true; return; }
      await native('resources.present', { lease: result.lease, action: 'preview', ...(props.presentationOwner ? { presentationOwner: props.presentationOwner } : {}) }, { timeout: 0 });
    } catch { if (active()) failed = true; }
    finally {
      try { await retire(); } catch { /* Best-effort cleanup on natural completion; explicit retire propagates. */ }
      if (fallback) finish(props.onFallback); else { if (failed && alive()) props.onError?.(t('mobile.files.error.readUnavailable')); finish(props.onClose); }
    }
  }
  effect(() => {
    const ready = !props.presentationOwner || (props.presentationReady?.() ?? false), visible = active();
    untracked(() => { if (!visible) { if (!retired) void retire().catch(() => {}).finally(() => finish(props.onClose)); } else if (!started && ready) { started = true; void openMedia(); } });
  });
  return null;
}
