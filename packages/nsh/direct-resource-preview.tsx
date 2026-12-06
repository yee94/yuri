import { cleanup, computed, effect, Image, lifecycle, reduceMotion, signal, untracked, View } from 'nsh';
import type { NativeMediaSource } from './attachment-presentation';
import { Icon } from './Icon';
import { t } from './i18n';
import { id } from './model';
import { NativeImagePreview, type NativeImagePreviewItem } from './native-image-preview';
import { ResourceRasterPresentation } from './resource-raster-presentation';
import type { ResourceRetirementOwner } from './resource-retirement';
import {
  directResourcePreviewKind,
  resourceCanPreview,
  resourceName,
  resourcePath,
  type DirectResourcePreviewKind,
  type ResourceContent,
} from './resources-model';
import { bindResourceRead } from './resources-request';
import { native, type RemoteRuntimeTarget } from './runtime';
import { runtimeScopeFrom, sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { app, epoch } from './state';

export type DirectResourceSource =
  | { kind: 'file'; directory: string; path: string; remote?: RemoteRuntimeTarget }
  | { kind: 'media'; media: NativeMediaSource };

export type DirectResourcePreviewProps = DirectResourceSource & {
  expectedHost?: RuntimeScope | null;
  active?: boolean;
  /** iOS only: anchor owner when presenting native media over an already-open modal sheet. */
  presentationOwner?: string;
  presentationReady?: () => boolean;
  retirementOwner?: (owner: ResourceRetirementOwner) => void;
  onClose: () => void;
  /** Invoked only when native reports an unsupported media codec so the caller can show Save/Share fallback. */
  onFallback?: () => void;
  onError?: (message: string) => void;
};

/**
 * Direct fullscreen preview for images (`NativeImagePreview`) and audio/video (`resources.present`),
 * bypassing the intermediate file sheet while preserving Host-scope fencing and lease retirement.
 */
export function DirectResourcePreview(props: DirectResourcePreviewProps) {
  const expectedHost = runtimeScopeFrom(props.expectedHost === undefined ? app.runtimeScope() : props.expectedHost);
  const generation = epoch();
  const mode: DirectResourcePreviewKind = props.kind === 'media'
    ? 'media'
    : directResourcePreviewKind(props.path) ?? 'media';
  const name = props.kind === 'media' ? props.media.name : resourceName(props.path);
  const sourceKey = props.kind === 'media'
    ? JSON.stringify(['direct-media', props.media.kind, props.media.name])
    : JSON.stringify(['direct-file', resourcePath(props.path), props.remote?.hostId ?? '']);

  let disposed = false;
  let closedNotified = false;
  let fallbackNotified = false;

  function notifyClose() {
    if (closedNotified || fallbackNotified || disposed) return;
    closedNotified = true;
    props.onClose();
  }

  function notifyFallback() {
    if (closedNotified || fallbackNotified || disposed) return;
    fallbackNotified = true;
    props.onFallback?.();
  }

  if (!expectedHost || !sameRuntimeScope(expectedHost, app.runtimeScope())) {
    props.retirementOwner?.({ retire: async () => {} });
    cleanup(() => { disposed = true; });
    queueMicrotask(() => {
      if (disposed) return;
      props.onError?.(t('mobile.files.error.readUnavailable'));
      notifyClose();
    });
    return null;
  }

  const scope = expectedHost;
  const readFile = props.kind === 'file'
    ? bindResourceRead(scope, native, props.remote ? { target: props.remote, directory: props.directory } : undefined)
    : undefined;

  let readAuthority = true;
  let retired = false;
  let started = false;
  let retirement: Promise<void> | undefined;
  let readID: string | undefined;
  let cleanupLease: string | undefined;

  const retiredSignal = signal(false);
  const active = () => !disposed
    && readAuthority
    && !retiredSignal()
    && generation === epoch()
    && sameRuntimeScope(scope, app.runtimeScope())
    && props.active !== false
    && lifecycle() === 'active';

  async function closeAndRelease(lease: string) {
    await native('resources.close', { lease }).catch(() => {});
    await native('resources.release', { lease }).catch(() => {});
  }

  if (mode === 'image') {
    const viewerOpen = signal(true);
    const content = signal<ResourceContent | null>(null);
    const failed = signal(false);
    let viewerClosed = false;
    let viewerCloseWaiters: Array<() => void> = [];

    function resolveViewerWaiters() {
      const waiters = viewerCloseWaiters;
      viewerCloseWaiters = [];
      waiters.forEach(resolve => resolve());
    }

    function retire(): Promise<void> {
      if (retired) return Promise.resolve();
      if (retirement) return retirement;
      readAuthority = false;
      if (!disposed) {
        retiredSignal.set(true);
        viewerOpen.set(false);
      }
      const pendingRead = readID;
      readID = undefined;
      retirement = Promise.resolve().then(async () => {
        if (pendingRead) await native('resources.cancel', { requestId: pendingRead }).catch(() => {});
        if (!viewerClosed && !disposed) {
          await new Promise<void>(resolve => { viewerCloseWaiters.push(resolve); });
        }
        const lease = cleanupLease;
        if (lease) {
          await native('resources.close', { lease });
          await native('resources.release', { lease });
        }
        cleanupLease = undefined;
        retired = true;
      }).finally(() => { retirement = undefined; });
      return retirement;
    }

    props.retirementOwner?.({ retire });
    cleanup(() => {
      disposed = true;
      resolveViewerWaiters();
      void retire().catch(() => {});
    });

    async function loadImage() {
      if (props.kind !== 'file' || !readFile) return;
      const requestId = id();
      readID = requestId;
      try {
        const next = await readFile(props.path, requestId) as ResourceContent;
        if (readID === requestId) readID = undefined;
        if (!active() || viewerClosed) {
          void native('resources.release', { lease: next.lease }).catch(() => {});
          return;
        }
        if (next.kind !== 'image') {
          void closeAndRelease(next.lease);
          failed.set(true);
          return;
        }
        cleanupLease = next.lease;
        content.set(next);
      } catch {
        if (readID === requestId) readID = undefined;
        if (active() && !viewerClosed) failed.set(true);
      }
    }

    effect(() => {
      const visible = active();
      untracked(() => {
        if (!visible || started) return;
        started = true;
        void loadImage();
      });
    });

    const previewItem = computed<NativeImagePreviewItem>(() => {
      const value = content();
      if (value && value.kind === 'image') {
        const lease = value.lease;
        return {
          src: value.thumbnail ?? '',
          label: name,
          intrinsicSize: value.width && value.height ? { width: value.width, height: value.height } : undefined,
          renderImage: (fullscreen: boolean) => fullscreen
            ? <ResourceRasterPresentation thumbnail={value.thumbnail} config={{ lease, expectedHost: scope, active: active() && content()?.lease === lease }} />
            : <Image class="w-full h-full" style={{ objectFit: 'contain' }} src={value.thumbnail ?? ''} />,
        };
      }
      if (failed()) {
        return { src: '', label: name };
      }
      return {
        src: '',
        label: name,
        renderImage: () => (
          <View testID="direct-image-loading" class="flex-1 items-center justify-center">
            <View class={active() && !reduceMotion() ? 'animate-spin' : undefined}>
              <Icon name="loader-4" size={24} color="#ffffff" />
            </View>
          </View>
        ),
      };
    });

    return (
      <NativeImagePreview
        open={viewerOpen()}
        items={[previewItem()]}
        active={active()}
        current={active}
        identity={sourceKey}
        onOpenChange={open => { if (!open) viewerOpen.set(false); }}
        onClosed={() => {
          viewerClosed = true;
          resolveViewerWaiters();
          void retire().catch(() => {}).finally(() => notifyClose());
        }}
      />
    );
  }

  function retire(): Promise<void> {
    if (retired) return Promise.resolve();
    if (retirement) return retirement;
    readAuthority = false;
    if (!disposed) retiredSignal.set(true);
    const pendingRead = readID;
    readID = undefined;
    retirement = Promise.resolve().then(async () => {
      if (pendingRead) await native('resources.cancel', { requestId: pendingRead }).catch(() => {});
      const lease = cleanupLease;
      if (lease) {
        await native('resources.close', { lease });
        await native('resources.release', { lease });
      }
      cleanupLease = undefined;
      retired = true;
    }).finally(() => { retirement = undefined; });
    return retirement;
  }

  props.retirementOwner?.({ retire });
  cleanup(() => {
    disposed = true;
    void retire().catch(() => {});
  });

  async function openMedia() {
    const requestId = id();
    readID = requestId;
    let fallback = false;
    let failed = false;
    try {
      const result = await (props.kind === 'media'
        ? native<ResourceContent>('resources.read', { source: props.media, requestId, expectedHost: scope })
        : readFile!(props.path, requestId)) as ResourceContent;
      if (readID === requestId) readID = undefined;
      if (!active()) {
        await closeAndRelease(result.lease);
        return;
      }
      cleanupLease = result.lease;
      if (!['video', 'audio'].includes(result.kind) || !resourceCanPreview(result)) {
        if (props.onFallback) {
          fallback = true;
          return;
        }
        failed = true;
        return;
      }
      const presenter = props.presentationOwner;
      const args = { lease: result.lease, action: 'preview', ...(presenter ? { presentationOwner: presenter } : {}) };
      await native('resources.present', args, { timeout: 0 });
    } catch {
      if (readID === requestId) readID = undefined;
      if (active()) failed = true;
    } finally {
      try { await retire(); } catch { /* Best-effort cleanup on natural completion; explicit retire propagates. */ }
      if (fallback) notifyFallback();
      else {
        if (failed && !disposed) props.onError?.(t('mobile.files.error.readUnavailable'));
        notifyClose();
      }
    }
  }

  effect(() => {
    const ready = !props.presentationOwner || (props.presentationReady?.() ?? false);
    const visible = active();
    untracked(() => {
      if (!visible) {
        if (!retired) void retire().catch(() => {}).finally(() => notifyClose());
        return;
      }
      if (started || !ready) return;
      started = true;
      void openMedia();
    });
  });

  return null;
}
