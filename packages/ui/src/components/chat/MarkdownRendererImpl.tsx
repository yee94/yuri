import React from 'react';
import DOMPurify from 'dompurify';
import morphdom from 'morphdom';
import { renderMermaidDiagram } from './markdown/mermaidRender';
import type { Part } from '@/lib/opencode/v2-types';
import { useEvent, useEventListener, useResizeObserver } from '@reactuses/core';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/i18n';
import { isExternalHttpUrl, openExternalUrl } from '@/lib/url';
import { useOptionalThemeSystem } from '@/contexts/useThemeSystem';
import { getDefaultTheme } from '@/lib/theme/themes';
import type { Theme } from '@/types/theme';
import type { ToolPopupContent } from './message/types';
import { FadeInOnReveal } from './message/FadeInOnReveal';
import { useUIStore } from '@/stores/useUIStore';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useHostRuntime } from '@/contexts/HostRuntimeProvider';
import type { EditorAPI } from '@/lib/api/types';
import { isMobileSurfaceRuntime } from '@/lib/runtimeSurface';
import { getClientPlatform } from '@/lib/platform';
import { renderMarkdownBlocks, renderMarkdownSyncBlocks } from './markdown/markdownCore';
import { highlightLinesInWorker } from './markdown/markdown-worker';
import {
  shouldPreserveStreamingFence,
  upgradeStreamingFenceHighlight,
} from './markdown/codeStreamHighlight';
import { ensureMarkdownShikiTheme, getMarkdownSyntaxVars } from './markdown/markdownTheme';
import { MarkdownLoadingPlaceholder } from './markdown/MarkdownLoadingSkeleton';
import { markdownHeightCacheKey, rememberMarkdownHeight } from './markdown/markdownHeightCache';
import {
  attachMarkdownInteractions,
  applyMarkdownCodeBlockWrapState,
  clearMarkdownImagePlaceholder,
  decorateMarkdown,
  setMarkdownImagePlaceholder,
  syncMarkdownCodeLineNumbers,
  type DecorateContext,
  type DecorateLabels,
  type MermaidControlOptions,
  type MermaidRender,
} from './markdown/decorate';
import { createMermaidViewerRegistry, MERMAID_BLOCK_SELECTOR, shouldRefreshMermaidViewers } from './markdown/mermaidViewer';
import { scheduleAfterPaintTask } from '@/lib/afterPaintTaskQueue';
import { resolveStreamingRenderCadence } from './streamingRenderCadence';
import { acquireMarkdownImage, needsRuntimeImageStream, resolveImageSource } from './imageSource';
import { getRuntimeTransportIdentity } from '@/lib/runtime-switch';
import { useSessionSurface } from './SessionSurfaceContext';
import { stripLeadingFrontmatter } from '@/lib/markdown/frontmatter';
import {
  FILE_REFERENCE_OPEN_TITLE,
  extractPathCandidateFromElement,
  getFileReferenceLinkLimit,
  getResolvedReference,
  openFileReferenceFromElement,
  probeFileReference,
  shouldOfferFileReference,
  type OpenFileReferenceOptions,
} from './fileReferenceActions';
import {
  BLOCK_PATH_TOKEN_SELECTOR,
  FILE_LINK_SELECTOR,
  copyPreservedFileLinkAttributes,
  isLocalPathHref,
} from './fileReferenceDecorate';

const useCurrentMermaidTheme = () => {
  const themeSystem = useOptionalThemeSystem();
  const fallbackLight = getDefaultTheme(false);
  const fallbackDark = getDefaultTheme(true);

  return themeSystem?.currentTheme
    ?? (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches
      ? fallbackDark
      : fallbackLight);
};

const useExternalLinkInteractions = ({
  containerRef,
  enabled,
  effectiveDirectory,
  openInAppBrowser,
  fileReference,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  enabled?: boolean;
  effectiveDirectory?: string;
  openInAppBrowser?: (directory: string, url: string) => void;
  fileReference?: OpenFileReferenceOptions;
}) => {
  const handleClick = useEvent((event: MouseEvent) => {
    if (enabled === false) {
      return;
    }

    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.shiftKey) {
      return;
    }

    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }

    if (target.closest(MARKDOWN_IMAGE_SELECTOR)) {
      return;
    }

    const anchor = target.closest('a[href]');
    if (!(anchor instanceof HTMLAnchorElement)) {
      return;
    }

    if (anchor.getAttribute('data-yuri-file-link') === 'true') {
      return;
    }

    const href = anchor.getAttribute('href') ?? '';
    if (isLocalPathHref(href)) {
      event.preventDefault();
      event.stopPropagation();
      if (fileReference && getResolvedReference(href, fileReference.effectiveDirectory, 'href')) {
        void openFileReferenceFromElement(anchor, fileReference);
      }
      return;
    }
    if (!isExternalHttpUrl(href)) {
      return;
    }

    if (event.metaKey || event.ctrlKey) return;

    event.preventDefault();
    event.stopPropagation();
    const directory = (effectiveDirectory || '').trim();
    if (!isMobileSurfaceRuntime() && directory && openInAppBrowser) {
      openInAppBrowser(directory, href);
      return;
    }
    void openExternalUrl(href);
  });

  // Always attach to the container; the handler no-ops when disabled. Passing
  // null would fall through useEventListener to window, which is wrong.
  useEventListener('click', handleClick, containerRef);
};

const MARKDOWN_IMAGE_SELECTOR = 'img:not([data-md-link-favicon="true"])';

const getMarkdownImageSource = (image: HTMLImageElement): string => (
  image.getAttribute('data-md-image-source') ?? image.getAttribute('src') ?? ''
);

type RelayImageState = {
  key: string;
  controller?: AbortController;
  objectUrl?: string;
  release?: () => void;
};

const useMarkdownImageInteractions = ({
  containerRef,
  effectiveDirectory,
  onShowPopup,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  effectiveDirectory: string;
  onShowPopup?: (content: ToolPopupContent) => void;
}) => {
  const transportIdentityRef = React.useRef<string | null>(null);
  const hostRuntime = useHostRuntime();
  const scope = hostRuntime?.entry.location.hostId ? hostRuntime.entry : undefined;
  transportIdentityRef.current ??= getRuntimeTransportIdentity();
  const transportIdentity = transportIdentityRef.current;
  const imagePreviewEnabled = Boolean(onShowPopup);
  const showPopup = useEvent((content: ToolPopupContent) => onShowPopup?.(content));
  const reconcileRef = React.useRef<(root: HTMLElement) => void>(() => {});
  const imagesRef = React.useRef(new Map<HTMLImageElement, RelayImageState>());
  const deferredImageCleanupTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconcileMarkdownImageResources = React.useMemo(
    () => (root: HTMLElement) => reconcileRef.current(root),
    [],
  );

  // useLayoutEffect so reconcile is armed before Morphdom's first-paint layout
  // commit decorates placeholders and immediately auto-loads them.
  React.useLayoutEffect(() => {
    const images = imagesRef.current;
    if (deferredImageCleanupTimerRef.current !== null) {
      clearTimeout(deferredImageCleanupTimerRef.current);
      deferredImageCleanupTimerRef.current = null;
    }

    reconcileRef.current = () => {};

    const container = containerRef.current;
    if (!container) return;

    const openImage = (image: HTMLImageElement) => {
      if (!imagePreviewEnabled) return;
      const images = Array.from(container.querySelectorAll<HTMLImageElement>(MARKDOWN_IMAGE_SELECTOR));
      const index = images.indexOf(image);
      if (index < 0) return;
      const gallery = images.map((item) => ({
        url: getMarkdownImageSource(item),
        filename: item.alt || getMarkdownImageSource(item) || undefined,
      })).filter((item) => item.url);
      const selectedSource = getMarkdownImageSource(image);
      const galleryIndex = gallery.findIndex((item) => item.url === selectedSource);
      const filename = image.alt || selectedSource;
      showPopup({
        open: true,
        title: filename,
        content: '',
        metadata: { tool: 'image-preview', filename },
        previewSource: image,
        image: { url: selectedSource, filename, gallery, index: Math.max(0, galleryIndex), directory: effectiveDirectory },
      });
    };

    // Runtime-file images (file://, absolute paths) must stream through the
    // runtime API on every transport — packaged Electron and local web both
    // block raw file:// img.src. Direct http(s)/data/blob images stay as-is.
    const clearImage = (image: HTMLImageElement) => {
      const state = images.get(image);
      if (!state) return;
      state.controller?.abort();
      state.release?.();
      images.delete(image);
    };

    const getImageKey = (image: HTMLImageElement): string | undefined => {
      const source = getMarkdownImageSource(image);
      const resolved = resolveImageSource(source, effectiveDirectory);
      if (!needsRuntimeImageStream(resolved)) {
        return undefined;
      }
      return `${transportIdentity}\n${effectiveDirectory}\n${source}`;
    };

    const ensureImageState = (image: HTMLImageElement): RelayImageState | undefined => {
      const key = getImageKey(image);
      if (!key) {
        clearImage(image);
        return undefined;
      }

      const existing = images.get(image);
      if (existing?.key === key) {
        return existing;
      }

      clearImage(image);
      const state = { key };
      images.set(image, state);
      return state;
    };

    const loadImage = (image: HTMLImageElement, state: RelayImageState) => {
      if (state.controller || state.objectUrl || !container.contains(image)) {
        return;
      }

      const source = getMarkdownImageSource(image);
      const resolved = resolveImageSource(source, effectiveDirectory);
      if (!needsRuntimeImageStream(resolved)) {
        clearImage(image);
        return;
      }

      const controller = new AbortController();
      state.controller = controller;
      image.setAttribute('data-md-image-state', 'loading');
      image.setAttribute('aria-busy', 'true');
      void acquireMarkdownImage(resolved.path, controller.signal, scope)
        .then((lease) => {
          const latest = images.get(image);
          if (
            !latest
            || latest !== state
            || latest.controller !== controller
            || controller.signal.aborted
          ) {
            lease.release();
            return;
          }
          latest.controller = undefined;
          latest.objectUrl = lease.url;
          latest.release = lease.release;
          image.src = lease.url;
        })
        .catch(() => {
          const latest = images.get(image);
          if (latest === state) {
            latest.controller = undefined;
            image.removeAttribute('aria-busy');
            image.setAttribute('data-md-image-state', 'error');
          }
        });
    };

    reconcileRef.current = (root) => {
      for (const [image, state] of images) {
        if (!root.contains(image) || getImageKey(image) !== state.key) {
          clearImage(image);
        }
      }
      for (const image of Array.from(root.querySelectorAll<HTMLImageElement>(MARKDOWN_IMAGE_SELECTOR))) {
        const state = ensureImageState(image);
        if (state && !state.objectUrl) {
          loadImage(image, state);
        }
      }
    };
    // React StrictMode re-runs layout effects after their cleanup while keeping
    // this DOM subtree mounted. Reconcile now so the next setup adopts the
    // existing stream instead of opening a second virtual-asset URL.
    reconcileRef.current(container);

    const activateImage = (image: HTMLImageElement) => {
      const state = ensureImageState(image);
      if (state && !state.objectUrl) {
        loadImage(image, state);
        return;
      }
      openImage(image);
    };

    const handleClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const image = target.closest<HTMLImageElement>(MARKDOWN_IMAGE_SELECTOR);
      if (!image) return;
      const state = images.get(image);
      if (!imagePreviewEnabled && !(state && !state.objectUrl)) return;
      event.preventDefault();
      event.stopPropagation();
      activateImage(image);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target;
      if (!(target instanceof HTMLImageElement) || !target.matches(MARKDOWN_IMAGE_SELECTOR)) return;
      const state = images.get(target);
      if (!imagePreviewEnabled && !(state && !state.objectUrl)) return;
      event.preventDefault();
      event.stopPropagation();
      activateImage(target);
    };
    const handleContextMenu = (event: MouseEvent) => {
      if (!imagePreviewEnabled) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const image = target.closest<HTMLImageElement>(MARKDOWN_IMAGE_SELECTOR);
      if (!image) return;
      event.preventDefault();
      event.stopPropagation();
    };

    const handleImageLoad = (event: Event) => {
      const image = event.target;
      if (!(image instanceof HTMLImageElement) || !image.matches(MARKDOWN_IMAGE_SELECTOR)) return;
      if (image.getAttribute('src') === image.getAttribute('data-md-placeholder-source')) return;
      clearMarkdownImagePlaceholder(image);
      image.setAttribute('data-md-image-state', 'loaded');
    };
    const handleImageError = (event: Event) => {
      const image = event.target;
      if (!(image instanceof HTMLImageElement) || !image.matches(MARKDOWN_IMAGE_SELECTOR)) return;
      image.removeAttribute('aria-busy');
      image.setAttribute('data-md-image-state', 'error');
    };
    container.addEventListener('load', handleImageLoad, true);
    container.addEventListener('error', handleImageError, true);
    container.addEventListener('click', handleClick);
    container.addEventListener('keydown', handleKeyDown);
    container.addEventListener('contextmenu', handleContextMenu);

    return () => {
      reconcileRef.current = () => {};
      container.removeEventListener('load', handleImageLoad, true);
      container.removeEventListener('error', handleImageError, true);
      container.removeEventListener('click', handleClick);
      container.removeEventListener('keydown', handleKeyDown);
      container.removeEventListener('contextmenu', handleContextMenu);
      // A StrictMode effect replay tears down and restores this effect in the
      // same task. Keep the virtual URL through that replay so Chromium never
      // races a just-cancelled yuri-asset request. A real unmount reaches
      // this timer without a following setup and releases every resource.
      deferredImageCleanupTimerRef.current = setTimeout(() => {
        deferredImageCleanupTimerRef.current = null;
        for (const image of Array.from(images.keys())) {
          if (container.contains(image)) {
            setMarkdownImagePlaceholder(image);
          }
          clearImage(image);
        }
      }, 0);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- lifecycle inputs are explicit; useEvent supplies the latest popup callback.
  }, [containerRef, effectiveDirectory, imagePreviewEnabled, transportIdentity, scope]);

  return { reconcileMarkdownImageResources, transportIdentity };
};

const DEFAULT_MERMAID_CONTROLS: MermaidControlOptions = {
  download: true,
  copy: true,
  showPanZoomControls: true,
};
const DEFAULT_MERMAID_FULLSCREEN_ENABLED = true;

export type MarkdownVariant = 'assistant' | 'tool' | 'reasoning';

interface MarkdownRendererProps {
  content: string;
  part?: Part;
  messageId: string;
  isAnimated?: boolean;
  skipFadeIn?: boolean;
  className?: string;
  isStreaming?: boolean;
  disableStreamAnimation?: boolean;
  sourceIsPaced?: boolean;
  variant?: MarkdownVariant;
  onShowPopup?: (content: ToolPopupContent) => void;
  enableFileReferences?: boolean;
  openLinksExternally?: boolean;
}

const FILE_REFERENCE_ANNOTATION_DELAY_MS = 160;

const useFileReferenceInteractions = ({
  containerRef,
  effectiveDirectory,
  editor,
  preferRuntimeEditor,
  onShowPopup,
  enabled,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  effectiveDirectory: string;
  editor?: EditorAPI;
  preferRuntimeEditor?: boolean;
  onShowPopup?: (content: ToolPopupContent) => void;
  enabled: boolean;
}) => {
  const hostRuntime = useHostRuntime();
  const scope = hostRuntime?.entry.location.hostId ? hostRuntime.entry : undefined;
  const annotationDebounceRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    let cancelled = false;
    const isMobileSurface = isMobileSurfaceRuntime();
    const fileReferenceLinkLimit = getFileReferenceLinkLimit();
    // File-reference highlighting runs on every surface. The annotation pass
    // issues filesystem `stat` probes (probeFileReference → /api/fs/stat);
    // concurrency and the bounded FILE_REFERENCE_STAT_CACHE live in
    // fileReferenceActions.ts. Mobile only annotates files it can preview.
    const fileReferencesEnabled = enabled;

    const clearFileLinkAttributes = (candidate: HTMLElement) => {
      candidate.removeAttribute('data-yuri-file-link');
      candidate.removeAttribute('data-yuri-file-ref');
      candidate.removeAttribute('data-yuri-file-path');
      candidate.removeAttribute('data-yuri-file-binary');
      if (candidate.getAttribute('title') === FILE_REFERENCE_OPEN_TITLE) {
        candidate.removeAttribute('title');
      }
      if (candidate.tagName.toLowerCase() !== 'a') {
        candidate.removeAttribute('role');
        candidate.removeAttribute('tabindex');
      }
    };

    const clearAnnotatedFileLinks = () => {
      const annotated = container.querySelectorAll<HTMLElement>(FILE_LINK_SELECTOR);
      for (const candidate of Array.from(annotated)) {
        clearFileLinkAttributes(candidate);
      }
    };

    if (!fileReferencesEnabled) {
      clearAnnotatedFileLinks();
      return;
    }

    const scheduleAnnotation = (delayMs = 0) => {
      if (annotationDebounceRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(annotationDebounceRef.current);
      }
      if (typeof window === 'undefined') {
        annotateFileLinks();
        return;
      }
      annotationDebounceRef.current = window.setTimeout(() => {
        annotationDebounceRef.current = null;
        window.requestAnimationFrame(() => {
          if (!cancelled) {
            annotateFileLinks();
          }
        });
      }, delayMs);
    };

    const annotateFileLinks = () => {
      const candidates = container.querySelectorAll<HTMLElement>(
        `[data-markdown="inline-code"], a, ${BLOCK_PATH_TOKEN_SELECTOR}`,
      );
      let linkedCount = 0;

      for (const candidate of Array.from(candidates)) {
        const rawCandidate = extractPathCandidateFromElement(candidate);
        const resolved = getResolvedReference(rawCandidate, effectiveDirectory, candidate.tagName.toLowerCase() === 'a' ? 'href' : 'path');

        if (!resolved) {
          clearFileLinkAttributes(candidate);
          continue;
        }

        if (linkedCount >= fileReferenceLinkLimit) {
          clearFileLinkAttributes(candidate);
          continue;
        }

        linkedCount += 1;

        if (
          candidate.getAttribute('data-yuri-file-link') === 'true'
          && candidate.getAttribute('data-yuri-file-path') === resolved.resolvedPath
        ) {
          continue;
        }

        void probeFileReference(resolved.resolvedPath, effectiveDirectory, scope).then((info) => {
          if (cancelled || !container.contains(candidate)) {
            return;
          }

          const latestRawCandidate = extractPathCandidateFromElement(candidate);
          const latestResolved = getResolvedReference(latestRawCandidate, effectiveDirectory, candidate.tagName.toLowerCase() === 'a' ? 'href' : 'path');
          if (!latestResolved || latestResolved.resolvedPath !== resolved.resolvedPath) {
            return;
          }
          if (!shouldOfferFileReference(latestResolved.resolvedPath, info, isMobileSurface)) {
            clearFileLinkAttributes(candidate);
            return;
          }

          candidate.setAttribute('data-yuri-file-link', 'true');
          candidate.setAttribute('data-yuri-file-ref', latestRawCandidate);
          candidate.setAttribute('data-yuri-file-path', latestResolved.resolvedPath);
          candidate.setAttribute('data-yuri-file-binary', String(info.isBinary));
          candidate.setAttribute('title', FILE_REFERENCE_OPEN_TITLE);
          if (candidate.tagName.toLowerCase() !== 'a') {
            candidate.setAttribute('role', 'button');
            candidate.setAttribute('tabindex', '0');
          }
        }).catch(() => {
          // Failed probes must not be remembered as authoritative missing files.
        });
      }
    };

    const openFileReference = (sourceElement: HTMLElement) => openFileReferenceFromElement(sourceElement, {
      scope,
      effectiveDirectory,
      editor,
      preferRuntimeEditor,
      onShowPopup,
    });

    const handleClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }

      if (target.closest(MARKDOWN_IMAGE_SELECTOR)) {
        return;
      }

      const fileRefElement = target.closest(FILE_LINK_SELECTOR);
      if (!(fileRefElement instanceof HTMLElement)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      void openFileReference(fileRefElement);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') {
        return;
      }

      const target = event.target;
      if (!(target instanceof HTMLElement) || target.getAttribute('data-yuri-file-link') !== 'true') {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      void openFileReference(target);
    };

    scheduleAnnotation(FILE_REFERENCE_ANNOTATION_DELAY_MS);

    const observer = new MutationObserver(() => {
      scheduleAnnotation(FILE_REFERENCE_ANNOTATION_DELAY_MS);
    });
    observer.observe(container, {
      childList: true,
      subtree: true,
    });

    container.addEventListener('click', handleClick);
    container.addEventListener('keydown', handleKeyDown);

    return () => {
      cancelled = true;
      if (annotationDebounceRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(annotationDebounceRef.current);
      }
      annotationDebounceRef.current = null;
      observer.disconnect();
      container.removeEventListener('click', handleClick);
      container.removeEventListener('keydown', handleKeyDown);
    };
  }, [containerRef, editor, effectiveDirectory, onShowPopup, preferRuntimeEditor, enabled, scope]);
};

const useMermaidInlineInteractions = ({
  containerRef,
  onShowPopup,
  enableFullscreen,
  enablePanZoom,
  allowMermaidWheelEvents,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  onShowPopup?: (content: ToolPopupContent) => void;
  enableFullscreen?: boolean;
  enablePanZoom?: boolean;
  allowMermaidWheelEvents?: boolean;
}) => {
  const showPopup = useEvent((content: ToolPopupContent) => onShowPopup?.(content));
  const popupEnabled = Boolean(onShowPopup);

  const handleMermaidClick = useEvent((event: MouseEvent) => {
    if (!enableFullscreen || !popupEnabled) {
      return;
    }

    const container = containerRef.current;
    if (!container) {
      return;
    }

    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }

    if (target.closest('button, a, [role="button"]')) {
      return;
    }

    const block = target.closest(MERMAID_BLOCK_SELECTOR);
    if (!block) {
      return;
    }

    if (block instanceof HTMLElement && block.hasAttribute('data-mermaid-suppress-click')) {
      block.removeAttribute('data-mermaid-suppress-click');
      return;
    }

    const renderedBlocks = Array.from(container.querySelectorAll<HTMLElement>(MERMAID_BLOCK_SELECTOR));
    const blockIndex = renderedBlocks.indexOf(block as HTMLElement);
    if (blockIndex < 0) {
      return;
    }

    const source = block instanceof HTMLElement ? block.getAttribute('data-md-source') : null;
    if (!source || source.trim().length === 0) {
      return;
    }

    const filename = `Diagram ${blockIndex + 1}`;
    showPopup({
      open: true,
      title: filename,
      content: '',
      metadata: {
        tool: 'mermaid-preview',
        filename,
      },
      mermaid: {
        url: `data:text/plain;charset=utf-8,${encodeURIComponent(source)}`,
        source,
        filename,
      },
      previewSource: block instanceof HTMLElement ? block : undefined,
    });
  });

  const handleInlineWheel = useEvent((event: WheelEvent) => {
    if (allowMermaidWheelEvents || enablePanZoom) {
      return;
    }

    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }

    const block = target.closest(MERMAID_BLOCK_SELECTOR);
    if (!block) {
      return;
    }

    // Keep regular page scroll while preventing Streamdown inline wheel-zoom handlers.
    event.stopPropagation();
  });

  useEventListener('click', handleMermaidClick, containerRef);
  // Capture-phase wheel needs matching removeEventListener options;
  // @reactuses/core useEventListener cleanup omits options, so keep a manual effect.
  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    container.addEventListener('wheel', handleInlineWheel, { capture: true, passive: true });
    return () => {
      container.removeEventListener('wheel', handleInlineWheel, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handleInlineWheel is useEvent-stable; identity must not control this effect.
  }, [containerRef]);
};

// ---------------------------------------------------------------------------
// Rendering core: marked -> math -> shiki -> sanitize -> decorate -> morphdom
// ---------------------------------------------------------------------------

// Streaming reveal cadence varies by native platform. Step sizes are auto-scaled
// so reveal throughput (chars/sec) stays constant across the selected cadence.
const PACE_BASELINE_MS = 24;
const MIN_REVEAL_CHARS_PER_FRAME = 1;
const MAX_CATCHUP_CHARS_PER_FRAME = 12;
const TEXT_SNAP = /[\s.,!?;:)\]]/;

const paceStep = (remaining: number, textPaceMs: number): number => {
  const base = remaining <= 12 ? 2 : remaining <= 48 ? 4 : remaining <= 96 ? 8 : Math.min(24, Math.ceil(remaining / 8));
  return Math.max(1, Math.round(base * (textPaceMs / PACE_BASELINE_MS)));
};

// Convert the original stepped cadence into an equivalent per-second throughput.
const charsPerSecond = (remaining: number, textPaceMs: number): number => (
  paceStep(remaining, textPaceMs) * (1000 / textPaceMs)
);

const nextRevealIndex = (text: string, start: number, revealChars: number): number => {
  const end = Math.min(text.length, start + revealChars);
  for (let i = end; i < Math.min(text.length, end + 8); i += 1) {
    if (TEXT_SNAP.test(text[i] ?? '')) return i + 1;
  }
  return end;
};

// Granular streaming reveal. Cheap because each step only re-runs the
// marked->morphdom pipeline (patching changed DOM nodes), with no React tree
// reconciliation of the markdown body.
const usePacedText = (content: string, streaming: boolean, textPaceMs: number): string => {
  const [shown, setShown] = React.useState<number>(() => (streaming ? 0 : content.length));
  const shownRef = React.useRef(shown);
  const carryRef = React.useRef(0);
  const lastTsRef = React.useRef<number | null>(null);
  shownRef.current = shown;

  React.useEffect(() => {
    if (!streaming || typeof window === 'undefined') {
      carryRef.current = 0;
      lastTsRef.current = null;
      setShown(content.length);
      return;
    }
    if (shownRef.current > content.length) {
      shownRef.current = content.length;
      carryRef.current = 0;
      setShown(content.length);
    }

    let frame: number | null = null;
    const tick = (ts: number) => {
      const current = Math.min(shownRef.current, content.length);
      if (current >= content.length) {
        frame = null;
        lastTsRef.current = null;
        return;
      }

      const lastTs = lastTsRef.current;
      if (lastTs === null) {
        lastTsRef.current = ts;
        frame = window.requestAnimationFrame(tick);
        return;
      }

      const dt = Math.min(ts - lastTs, 100);
      lastTsRef.current = ts;
      carryRef.current += charsPerSecond(content.length - current, textPaceMs) * (dt / 1000);
      const revealChars = Math.min(MAX_CATCHUP_CHARS_PER_FRAME, Math.floor(carryRef.current));

      if (revealChars >= MIN_REVEAL_CHARS_PER_FRAME) {
        carryRef.current -= revealChars;
        const next = nextRevealIndex(content, current, revealChars);
        shownRef.current = next;
        setShown(next);
      }

      frame = window.requestAnimationFrame(tick);
    };

    if (shownRef.current < content.length) {
      frame = window.requestAnimationFrame(tick);
    }

    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [content, streaming, textPaceMs]);

  if (!streaming) return content;
  return content.slice(0, Math.min(shown, content.length));
};

const useDecorateContext = (
  currentTheme: Theme,
  deferCodeLineNumberSync: boolean,
  onPreviewLoopback?: (url: string) => void,
  mermaidControls: MermaidControlOptions = DEFAULT_MERMAID_CONTROLS,
  imageTransportIdentity = getRuntimeTransportIdentity(),
  imageEffectiveDirectory = '',
  imagePreviewEnabled = false,
): DecorateContext => {
  const { t } = useI18n();
  const labels: DecorateLabels = React.useMemo(() => ({
    copy: t('markdownRenderer.code.actions.copyTitle'),
    copied: t('markdownRenderer.code.actions.copiedTitle'),
    enableCodeWrap: t('markdownRenderer.code.actions.enableWrapTitle'),
    disableCodeWrap: t('markdownRenderer.code.actions.disableWrapTitle'),
    copyDiagram: t('markdownRenderer.mermaid.actions.copySourceTitle'),
    downloadDiagram: t('markdownRenderer.mermaid.actions.downloadSvgTitle'),
    zoomInDiagram: t('markdownRenderer.mermaid.actions.zoomInTitle'),
    zoomOutDiagram: t('markdownRenderer.mermaid.actions.zoomOutTitle'),
    resetDiagramView: t('markdownRenderer.mermaid.actions.resetViewTitle'),
    previewLabel: t('terminalView.preview.open'),
    previewTitle: t('terminalView.preview.openTitle'),
  }), [t]);

  const codeBlockLineWrap = useUIStore((state) => state.codeBlockLineWrap);
  const setCodeBlockLineWrap = useUIStore((state) => state.setCodeBlockLineWrap);
  const toggleCodeBlockLineWrap = useEvent(() => {
    setCodeBlockLineWrap(!useUIStore.getState().codeBlockLineWrap);
  });

  return React.useMemo<DecorateContext>(() => {
    const renderMermaid = (source: string): MermaidRender =>
      renderMermaidDiagram(source, currentTheme);
    return {
      labels,
      mermaidControls,
      codeBlockLineWrap,
      deferCodeLineNumberSync,
      onToggleCodeBlockLineWrap: toggleCodeBlockLineWrap,
      renderMermaid,
      onPreviewLoopback,
      imageTransportIdentity,
      imageEffectiveDirectory,
      imagePreviewEnabled,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- toggleCodeBlockLineWrap is useEvent-stable; identity must not control this memo.
  }, [currentTheme, labels, mermaidControls, codeBlockLineWrap, deferCodeLineNumberSync, onPreviewLoopback, imageTransportIdentity, imageEffectiveDirectory, imagePreviewEnabled]);
};

// Runs the async render pipeline into the container and keeps a stable
// delegated interaction listener attached.
const useMorphdomMarkdown = ({
  containerRef,
  text,
  streaming,
  cacheKey,
  syntaxVars,
  ctx,
  reconcileMarkdownImageResources,
  onRichContentReady,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  text: string;
  streaming: boolean;
  cacheKey: string;
  syntaxVars: Record<string, string>;
  ctx: DecorateContext;
  reconcileMarkdownImageResources: (root: HTMLElement) => void;
  onRichContentReady?: () => void;
}) => {
  const externalContent = useSessionSurface().capabilities.externalMarkdownContent !== false;
  const safeHtml = useEvent((html: string) => externalContent ? html : DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true, mathMl: true },
    FORBID_TAGS: ['a', 'img', 'picture', 'source', 'audio', 'video', 'iframe', 'form', 'style', 'object', 'embed'],
    FORBID_ATTR: ['href', 'src', 'srcset', 'style'],
    ALLOW_DATA_ATTR: false,
  }));
  React.useEffect(() => {
    ensureMarkdownShikiTheme();
  }, []);

  const mermaidViewerRef = React.useRef<ReturnType<typeof createMermaidViewerRegistry> | null>(null);
  const notifyRichContentReady = useEvent(() => {
    onRichContentReady?.();
  });
  const refreshMermaidViewers = useEvent(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    if (!mermaidViewerRef.current) {
      if (!shouldRefreshMermaidViewers(container)) {
        return;
      }
      mermaidViewerRef.current = createMermaidViewerRegistry(container);
      return;
    }
    mermaidViewerRef.current.refresh();
  });

  // First paint must never flash a loading skeleton over Markdown that the user
  // already saw while streaming. Sync-render into an empty target for both live
  // and completed mounts; completed mounts also reveal in this layout pass so
  // React can drop the placeholder before the browser paints. Async morphdom
  // still upgrades to the rich DOM afterward — never expose raw source.
  // Decoration runs here too (full pass, same as the async commit): tables only
  // reach their final nowrap geometry and code blocks only gain their card
  // chrome through decorate, so deferring it reshapes the layout a frame later
  // — a visible jump the virtualizer then compensates. All passes are
  // idempotent, so the async re-decoration morphs equal structures.
  React.useLayoutEffect(() => {
    const container = containerRef.current;
    const target = container?.querySelector<HTMLElement>('[data-markdown-content]') ?? container;
    if (!target) return;
    if (text && target.childNodes.length === 0) {
      // One element per async render block, so the async pass upgrades each
      // block in place rather than reshaping one whole-document block.
      for (const html of renderMarkdownSyncBlocks(text)) {
        const block = document.createElement('div');
        block.setAttribute('data-md-block', '');
        // `display:contents` keeps margin-collapsing/spacing identical to a flat
        // HTML body — the wrapper exists only for per-block reconciliation.
        block.style.display = 'contents';
        block.innerHTML = safeHtml(html);
        decorateMarkdown(block, ctx);
        target.appendChild(block);
      }
      reconcileMarkdownImageResources(target);
      if (!streaming) {
        notifyRichContentReady();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- notifyRichContentReady is useEvent-stable and must not control this effect.
  }, [containerRef, ctx, externalContent, reconcileMarkdownImageResources, safeHtml, streaming, text]);

  React.useEffect(() => () => {
    mermaidViewerRef.current?.cleanup();
    mermaidViewerRef.current = null;
  }, []);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const target = container.querySelector<HTMLElement>('[data-markdown-content]') ?? container;
    let active = true;
    const renderAbortController = new AbortController();
    let cancelQueuedRender = () => {};
    let cancelQueuedCommit = () => {};

    const commitPlainTextFailureFallback = () => {
      if (!active || streaming || renderAbortController.signal.aborted) {
        return;
      }
      target.replaceChildren();
      const block = document.createElement('div');
      block.setAttribute('data-md-block', '');
      block.setAttribute('data-md-render-fallback', 'text');
      block.style.display = 'contents';
      const fallback = document.createElement('span');
      fallback.style.whiteSpace = 'pre-wrap';
      fallback.textContent = text;
      block.appendChild(fallback);
      target.appendChild(block);
      reconcileMarkdownImageResources(target);
      notifyRichContentReady();
    };

    const commitBlocks = (blocks: Awaited<ReturnType<typeof renderMarkdownBlocks>>) => {
      if (!active) {
        return;
      }
      const existing = Array.from(target.children) as HTMLElement[];

      // Reconcile per block: only re-morph blocks whose content changed, leaving
      // stable leading blocks untouched. Keeps per-stream-step DOM work bounded
      // to the trailing (growing) block instead of the whole message.
      blocks.forEach((block, index) => {
        let el = existing[index];
        if (!el) {
          el = document.createElement('div');
          el.setAttribute('data-md-block', '');
          el.style.display = 'contents';
          target.appendChild(el);
        }
        const blockId = externalContent ? block.id : `inert:${block.id}`;
        if (el.getAttribute('data-md-id') === blockId) return;

        const temp = document.createElement('div');
        temp.innerHTML = safeHtml(block.html);
        decorateMarkdown(temp, ctx);
        const hadMermaidBlock = shouldRefreshMermaidViewers(el);
        const tempHasMermaidBlock = shouldRefreshMermaidViewers(temp);
        morphdom(el, temp, {
          childrenOnly: true,
          onBeforeElUpdated: (fromEl, toEl) => {
            if (shouldPreserveStreamingFence(fromEl, toEl)) {
              return false;
            }
            copyPreservedFileLinkAttributes(fromEl, toEl);
            if (fromEl instanceof HTMLImageElement && toEl instanceof HTMLImageElement) {
              const source = fromEl.getAttribute('data-md-image-source');
              if (source && source === toEl.getAttribute('data-md-image-source')) {
                const src = fromEl.getAttribute('src');
                if (src === null) toEl.removeAttribute('src');
                else toEl.setAttribute('src', src);
                toEl.className = fromEl.className;
                for (const attribute of ['data-md-image-state', 'data-md-placeholder-source', 'aria-busy']) {
                  const value = fromEl.getAttribute(attribute);
                  if (value === null) toEl.removeAttribute(attribute);
                  else toEl.setAttribute(attribute, value);
                }
              }
            }
            return !fromEl.isEqualNode(toEl);
          },
        });
        el.setAttribute('data-md-id', blockId);
        if (hadMermaidBlock || tempHasMermaidBlock || shouldRefreshMermaidViewers(el)) {
          refreshMermaidViewers();
        }
      });

      // Remove any trailing block elements no longer present.
      const hadMermaidBeforeTrailingCleanup = shouldRefreshMermaidViewers(target);
      let removedMermaidBlock = false;
      for (let i = existing.length - 1; i >= blocks.length; i -= 1) {
        const removed = existing[i];
        if (removed && shouldRefreshMermaidViewers(removed)) {
          removedMermaidBlock = true;
        }
        removed?.remove();
      }
      if (removedMermaidBlock || (existing.length > blocks.length && hadMermaidBeforeTrailingCleanup)) {
        refreshMermaidViewers();
      }
      reconcileMarkdownImageResources(target);

      // Decorate leaves the line-number gutter out, so settled content adds it
      // here (idempotent — blocks that already have one are left alone).
      if (!ctx.deferCodeLineNumberSync) {
        applyMarkdownCodeBlockWrapState(target, ctx.codeBlockLineWrap, ctx.labels);
      }
      void upgradeStreamingFenceHighlight(target, highlightLinesInWorker, {
        signal: renderAbortController.signal,
        priority: 'visible',
      });
      notifyRichContentReady();
    };

    const commitBlocksSafely = (blocks: Awaited<ReturnType<typeof renderMarkdownBlocks>>) => {
      try {
        commitBlocks(blocks);
      } catch {
        commitPlainTextFailureFallback();
      }
    };

    const renderBlocks = () => {
      void renderMarkdownBlocks(text, streaming, cacheKey, renderAbortController.signal).then((blocks) => {
        if (!active) {
          return;
        }
        if (streaming) {
          commitBlocksSafely(blocks);
          return;
        }
        cancelQueuedCommit = scheduleAfterPaintTask(
          () => commitBlocksSafely(blocks),
          { priority: 'visible' },
        );
      }).catch(commitPlainTextFailureFallback);
    };

    if (streaming) {
      renderBlocks();
    } else {
      cancelQueuedRender = scheduleAfterPaintTask(renderBlocks, { priority: 'visible' });
    }

    return () => {
      active = false;
      renderAbortController.abort();
      cancelQueuedRender();
      cancelQueuedCommit();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refreshMermaidViewers / notifyRichContentReady are useEvent-stable and must not control this effect.
  }, [containerRef, text, streaming, cacheKey, ctx, externalContent, safeHtml, reconcileMarkdownImageResources]);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    return attachMarkdownInteractions(container, ctx);
  }, [containerRef, ctx]);

  // Apply syntax CSS variables imperatively so they survive morphdom updates.
  React.useEffect(() => {
    const container = containerRef.current;
    const target = container?.querySelector<HTMLElement>('[data-markdown-content]') ?? container;
    if (!target) return;
    for (const [key, value] of Object.entries(syntaxVars)) {
      target.style.setProperty(key, value);
    }
  }, [containerRef, syntaxVars]);

  React.useEffect(() => {
    const container = containerRef.current;
    const target = container?.querySelector<HTMLElement>('[data-markdown-content]') ?? container;
    if (!target) return;
    if (ctx.deferCodeLineNumberSync) return;
    applyMarkdownCodeBlockWrapState(target, ctx.codeBlockLineWrap, ctx.labels);
  }, [containerRef, ctx.codeBlockLineWrap, ctx.deferCodeLineNumberSync, ctx.labels]);

  const codeLineNumberFrameRef = React.useRef<number | null>(null);
  const handleCodeLineNumberResize = useEvent(() => {
    const container = containerRef.current;
    const target = container?.querySelector<HTMLElement>('[data-markdown-content]') ?? container;
    if (!target) return;
    if (codeLineNumberFrameRef.current !== null) {
      window.cancelAnimationFrame(codeLineNumberFrameRef.current);
    }
    codeLineNumberFrameRef.current = window.requestAnimationFrame(() => {
      codeLineNumberFrameRef.current = null;
      syncMarkdownCodeLineNumbers(target);
    });
  });
  useResizeObserver(containerRef, handleCodeLineNumberResize);
  React.useEffect(() => () => {
    if (codeLineNumberFrameRef.current !== null) {
      window.cancelAnimationFrame(codeLineNumberFrameRef.current);
    }
  }, []);
};

const markdownContentClassName = (variant: MarkdownVariant): string =>
  variant === 'tool'
    ? 'markdown-content markdown-tool'
    : variant === 'reasoning'
      ? 'markdown-content markdown-reasoning'
      : 'markdown-content leading-relaxed';

// The rendered Markdown — not the placeholder — is what holds the container
// open, so revealing it never changes the box height and needs no measurement.
// Measuring here used to force a synchronous layout per renderer, and a batch of
// rows revealing together turned that into read/write layout thrashing.
const useRichMarkdownReveal = (initiallyReady: boolean): [boolean, () => void] => {
  const [richReady, setRichReady] = React.useState(initiallyReady);
  const revealedRef = React.useRef(initiallyReady);

  const reveal = useEvent(() => {
    if (revealedRef.current) return;
    revealedRef.current = true;
    setRichReady(true);
  });

  return [richReady, reveal];
};

/**
 * Records what this content actually renders to, so the deferred placeholder in
 * `MarkdownRenderer` can reserve the right box next time the row is recycled
 * out of and back into the virtualized window. Observed box sizes come from the
 * ResizeObserver entry, so nothing here forces a synchronous layout.
 */
const useMarkdownHeightMemo = (
  containerRef: React.RefObject<HTMLDivElement | null>,
  cacheKey: string,
  enabled: boolean,
): void => {
  const enabledRef = React.useRef(enabled);
  enabledRef.current = enabled;
  const cacheKeyRef = React.useRef(cacheKey);
  cacheKeyRef.current = cacheKey;

  const handleResize = useEvent<ResizeObserverCallback>((entries) => {
    if (!enabledRef.current) return;
    const entry = entries[0];
    if (!entry) return;
    const box = entry.borderBoxSize?.[0];
    const height = box ? box.blockSize : entry.contentRect.height;
    const width = box ? box.inlineSize : entry.contentRect.width;
    rememberMarkdownHeight(cacheKeyRef.current, height, width);
  });

  useResizeObserver(containerRef, handleResize);
};

const MarkdownRendererImpl: React.FC<MarkdownRendererProps> = ({
  content,
  part,
  messageId,
  isAnimated = true,
  skipFadeIn = false,
  className,
  isStreaming = false,
  disableStreamAnimation = false,
  sourceIsPaced = false,
  variant = 'assistant',
  onShowPopup,
  enableFileReferences = true,
  openLinksExternally = false,
}) => {
  const currentTheme = useCurrentMermaidTheme();
  const { capabilities } = useSessionSurface();
  const allowFileReferences = enableFileReferences && capabilities.externalMarkdownContent !== false;
  const { editor, runtime } = useRuntimeAPIs();
  const hostRuntime = useHostRuntime();
  const containerRef = React.useRef<HTMLDivElement>(null);
  const effectiveDirectory = useEffectiveDirectory() ?? '';

  const openInAppBrowser = useEvent((directory: string, url: string) => {
    useUIStore.getState().openContextBrowser(directory, url);
  });

  // Loopback markdown chrome previously opened Preview; session-body links now
  // always open the in-app Browser panel (same as primary http(s) clicks).
  const handlePreviewLoopback = useEvent((url: string) => {
    if (!effectiveDirectory) return;
    openInAppBrowser(effectiveDirectory, url);
  });

  const live = isStreaming && !disableStreamAnimation;
  const streamingRenderCadence = resolveStreamingRenderCadence(getClientPlatform());
  const pacedText = usePacedText(sourceIsPaced ? '' : content, live && !sourceIsPaced, streamingRenderCadence.markdownPaceMs);
  const displayText = sourceIsPaced ? content : pacedText;
  const [richReady, revealRichContent] = useRichMarkdownReveal(live);

  useMermaidInlineInteractions({
    containerRef,
    onShowPopup,
    enableFullscreen: DEFAULT_MERMAID_FULLSCREEN_ENABLED,
    enablePanZoom: DEFAULT_MERMAID_CONTROLS.showPanZoomControls,
  });
  useFileReferenceInteractions({
    containerRef,
    effectiveDirectory,
    editor,
    preferRuntimeEditor: runtime.isVSCode,
    onShowPopup,
    enabled: allowFileReferences && !isStreaming,
  });
  useExternalLinkInteractions({
    containerRef,
    effectiveDirectory,
    openInAppBrowser: openLinksExternally ? undefined : openInAppBrowser,
    fileReference: allowFileReferences && !isStreaming ? { effectiveDirectory, scope: hostRuntime?.entry.location.hostId ? hostRuntime.entry : undefined, editor, preferRuntimeEditor: runtime.isVSCode, onShowPopup } : undefined,
  });
  const {
    reconcileMarkdownImageResources,
    transportIdentity: imageTransportIdentity,
  } = useMarkdownImageInteractions({ containerRef, effectiveDirectory, onShowPopup });

  const syntaxVars = React.useMemo(() => getMarkdownSyntaxVars(currentTheme), [currentTheme]);
  const ctx = useDecorateContext(
    currentTheme,
    live,
    effectiveDirectory ? handlePreviewLoopback : undefined,
    DEFAULT_MERMAID_CONTROLS,
    imageTransportIdentity,
    effectiveDirectory,
    Boolean(onShowPopup),
  );
  const cacheKey = `markdown-${part?.id ? `part-${part.id}` : `message-${messageId}`}`;

  useMorphdomMarkdown({
    containerRef,
    text: displayText,
    streaming: live,
    cacheKey,
    syntaxVars,
    ctx,
    reconcileMarkdownImageResources,
    onRichContentReady: revealRichContent,
  });

  // A streaming turn grows every frame, and an unrevealed container is still
  // showing the placeholder — neither height describes the settled render.
  useMarkdownHeightMemo(
    containerRef,
    richReady && !isStreaming ? markdownHeightCacheKey(content, variant) : '',
    richReady && !isStreaming,
  );

  const markdownContent = (
    <div
      aria-busy={!richReady || undefined}
      className={cn('relative break-words w-full min-w-0', className)}
      data-markdown-ready={richReady ? 'true' : 'false'}
      data-markdown-hydration={richReady ? 'ready' : 'pending'}
      ref={containerRef}
    >
      {!richReady && (
        <div
          className={cn(
            markdownContentClassName(variant),
            // overflow-clip: mobile.css turns .overflow-hidden into a scrollport.
            'pointer-events-none absolute inset-0 overflow-clip',
          )}
        >
          <MarkdownLoadingPlaceholder content={displayText} />
        </div>
      )}
      <div
        aria-hidden={!richReady || undefined}
        className={cn(markdownContentClassName(variant), !richReady && 'invisible')}
        data-markdown-content
      />
    </div>
  );

  if (isAnimated) {
    return (
      <FadeInOnReveal key={cacheKey} skipAnimation={skipFadeIn}>
        {markdownContent}
      </FadeInOnReveal>
    );
  }

  return markdownContent;
};

export const MarkdownRenderer = React.memo(MarkdownRendererImpl, (prev, next) => {
  return prev.content === next.content
    && prev.isStreaming === next.isStreaming
    && prev.disableStreamAnimation === next.disableStreamAnimation
    && prev.sourceIsPaced === next.sourceIsPaced
    && prev.variant === next.variant
    && prev.isAnimated === next.isAnimated
    && prev.skipFadeIn === next.skipFadeIn
    && prev.className === next.className
    && prev.messageId === next.messageId
    && prev.onShowPopup === next.onShowPopup
    && prev.enableFileReferences === next.enableFileReferences
    && prev.openLinksExternally === next.openLinksExternally
    && prev.part?.id === next.part?.id;
});

const SimpleMarkdownRendererImpl: React.FC<{
  content: string;
  className?: string;
  variant?: MarkdownVariant;
  disableLinkSafety?: boolean;
  stripFrontmatter?: boolean;
  baseDirectory?: string;
  onShowPopup?: (content: ToolPopupContent) => void;
  mermaidControls?: MermaidControlOptions;
  mermaidTheme?: Theme;
  allowMermaidWheelEvents?: boolean;
  enableFileReferences?: boolean;
}> = ({
  content,
  className,
  variant = 'assistant',
  disableLinkSafety,
  stripFrontmatter = false,
  baseDirectory,
  onShowPopup,
  mermaidControls = DEFAULT_MERMAID_CONTROLS,
  mermaidTheme,
  allowMermaidWheelEvents = false,
  enableFileReferences = true,
}) => {
  const { editor, runtime } = useRuntimeAPIs();
  const hostRuntime = useHostRuntime();
  const currentTheme = useCurrentMermaidTheme();
  const { capabilities } = useSessionSurface();
  const allowFileReferences = enableFileReferences && capabilities.externalMarkdownContent !== false;
  const containerRef = React.useRef<HTMLDivElement>(null);
  const [richReady, revealRichContent] = useRichMarkdownReveal(false);
  const activeDirectory = useEffectiveDirectory() ?? '';
  const effectiveDirectory = baseDirectory ?? activeDirectory;

  const renderedContent = React.useMemo(
    () => (stripFrontmatter ? stripLeadingFrontmatter(content) : content),
    [content, stripFrontmatter],
  );

  useMermaidInlineInteractions({
    containerRef,
    onShowPopup,
    enableFullscreen: DEFAULT_MERMAID_FULLSCREEN_ENABLED,
    enablePanZoom: mermaidControls.showPanZoomControls,
    allowMermaidWheelEvents,
  });
  const openInAppBrowser = useEvent((directory: string, url: string) => {
    useUIStore.getState().openContextBrowser(directory, url);
  });

  useFileReferenceInteractions({
    containerRef,
    effectiveDirectory,
    editor,
    preferRuntimeEditor: runtime.isVSCode,
    onShowPopup,
    enabled: allowFileReferences,
  });
  useExternalLinkInteractions({
    containerRef,
    enabled: !disableLinkSafety,
    effectiveDirectory,
    openInAppBrowser,
    fileReference: allowFileReferences ? { effectiveDirectory, scope: hostRuntime?.entry.location.hostId ? hostRuntime.entry : undefined, editor, preferRuntimeEditor: runtime.isVSCode, onShowPopup } : undefined,
  });
  const {
    reconcileMarkdownImageResources,
    transportIdentity: imageTransportIdentity,
  } = useMarkdownImageInteractions({ containerRef, effectiveDirectory, onShowPopup });

  const syntaxVars = React.useMemo(() => getMarkdownSyntaxVars(currentTheme), [currentTheme]);
  const ctx = useDecorateContext(
    mermaidTheme ?? currentTheme,
    false,
    undefined,
    mermaidControls,
    imageTransportIdentity,
    effectiveDirectory,
    Boolean(onShowPopup),
  );

  useMorphdomMarkdown({
    containerRef,
    text: renderedContent,
    streaming: false,
    cacheKey: `simple:${variant}`,
    syntaxVars,
    ctx,
    reconcileMarkdownImageResources,
    onRichContentReady: revealRichContent,
  });

  return (
    <div
      aria-busy={!richReady || undefined}
      className={cn('relative break-words w-full min-w-0', className)}
      data-markdown-ready={richReady ? 'true' : 'false'}
      data-markdown-hydration={richReady ? 'ready' : 'pending'}
      ref={containerRef}
    >
      {!richReady && (
        <div
          className={cn(
            markdownContentClassName(variant),
            // overflow-clip: mobile.css turns .overflow-hidden into a scrollport.
            'pointer-events-none absolute inset-0 overflow-clip',
          )}
        >
          <MarkdownLoadingPlaceholder content={renderedContent} />
        </div>
      )}
      <div
        aria-hidden={!richReady || undefined}
        className={cn(markdownContentClassName(variant), !richReady && 'invisible')}
        data-markdown-content
      />
    </div>
  );
};

export const SimpleMarkdownRenderer = React.memo(SimpleMarkdownRendererImpl, (prev, next) => {
  const prevMermaidControls = prev.mermaidControls ?? DEFAULT_MERMAID_CONTROLS;
  const nextMermaidControls = next.mermaidControls ?? DEFAULT_MERMAID_CONTROLS;

  return prev.content === next.content
    && prev.variant === next.variant
    && prev.className === next.className
    && prev.disableLinkSafety === next.disableLinkSafety
    && prev.stripFrontmatter === next.stripFrontmatter
    && prev.baseDirectory === next.baseDirectory
    && prev.onShowPopup === next.onShowPopup
    && prevMermaidControls.download === nextMermaidControls.download
    && prevMermaidControls.copy === nextMermaidControls.copy
    && prevMermaidControls.showPanZoomControls === nextMermaidControls.showPanZoomControls
    && prev.mermaidTheme === next.mermaidTheme
    && prev.allowMermaidWheelEvents === next.allowMermaidWheelEvents
    && prev.enableFileReferences === next.enableFileReferences;
});
