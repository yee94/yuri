import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

mock.module('./markdown/markdown-shiki.worker.ts?worker&url', () => ({ default: '' }));

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'FileAttachment.tsx'), 'utf8');
const manualImageGroupSource = source.slice(
  source.indexOf('const MessageManualImageLoadGroup'),
  source.indexOf('const MESSAGE_IMAGE_VISIBILITY_OPTIONS'),
);
const compactDisplaySource = source.slice(
  source.indexOf('if (compact) {'),
  source.indexOf('MessageFilesDisplay.displayName'),
);
const messageBodySource = readFileSync(join(here, 'message/MessageBody.tsx'), 'utf8');
const messageDirectory = join(here, '../../lib/i18n/messages');
const localeFiles = ['en.ts', 'es.ts', 'fr.ts', 'ja.ts', 'ko.ts', 'pl.ts', 'pt-BR.ts', 'uk.ts', 'zh-CN.ts', 'zh-TW.ts'];

const {
  dedupeMessageFileParts,
  filePartDedupeKey,
  filePartImageKnownBytes,
  filePartImageManualLoadRequired,
  isDirectImageUrl,
  messageSlimImageManualLoadRequired,
  resolveMessageDisplayFiles,
  resolveMessageImageCardKey,
  resolveSlimImageMaterializationStatus,
} = await import('./FileAttachment');
const { RELAY_IMAGE_AUTO_LOAD_MAX_BYTES } = await import('./imageSource');

describe('slim transcript image attachments', () => {
  test('uses part identity across slim to full replacement and keeps the full record in the same slot', () => {
    const slim = {
      id: 'part-image-1',
      type: 'file',
      mime: 'image/png',
      filename: 'capture.png',
      slim: true,
    };
    const full = {
      ...slim,
      slim: false,
      url: 'data:image/png;base64,full',
    };

    expect(filePartDedupeKey(slim)).toBe('part:part-image-1');
    expect(filePartDedupeKey(full)).toBe('part:part-image-1');
    expect(dedupeMessageFileParts([slim, full])).toEqual([full]);
  });

  test('upgrades a timeline slim image with the live Query file part', () => {
    const slim = {
      id: 'part-image-1',
      type: 'file',
      mime: 'image/png',
      filename: 'capture.png',
      slim: true,
    };
    const full = {
      ...slim,
      slim: false,
      url: 'data:image/png;base64,full',
    };
    expect(resolveMessageDisplayFiles([slim], [full])).toEqual([full]);
    expect(resolveMessageDisplayFiles([slim], [])).toEqual([slim]);
    const urlLess = { id: 'part-image-1', type: 'file', mime: 'image/png', filename: 'capture.png' };
    expect(resolveMessageDisplayFiles([urlLess], [full])).toEqual([full]);
  });

  test('does not turn tool or text parts into unnamed files', () => {
    const slim = {
      id: 'part-image-1',
      type: 'file',
      mime: 'image/png',
      filename: 'capture.png',
      slim: true,
    };
    const tool = { id: 'prt_tool', type: 'tool', tool: 'bash' };
    const text = { id: 'prt_text', type: 'text', text: 'hello' };
    expect(resolveMessageDisplayFiles([text, tool, slim], [tool, text])).toEqual([slim]);
    expect(resolveMessageDisplayFiles([text, tool], [tool, text])).toEqual([]);
  });

  test('does not append extra live file parts that were not on the snapshot', () => {
    const slim = {
      id: 'part-image-1',
      type: 'file',
      mime: 'image/png',
      filename: 'capture.png',
      slim: true,
    };
    const extra = {
      id: 'part-extra',
      type: 'file',
      mime: 'application/octet-stream',
      url: 'file:///tmp/extra.bin',
    };
    expect(resolveMessageDisplayFiles([slim], [slim, extra])).toEqual([slim]);
  });

  test('does not treat a ready Query plus a still-slim snapshot as a load failure', () => {
    expect(resolveSlimImageMaterializationStatus({
      hasSlimImage: true,
      flightActive: false,
      failed: false,
      repositoryStatus: 'ready',
    })).toBe('idle');
    expect(resolveSlimImageMaterializationStatus({
      hasSlimImage: true,
      flightActive: true,
      failed: false,
      repositoryStatus: 'ready',
    })).toBe('loading');
    expect(resolveSlimImageMaterializationStatus({
      hasSlimImage: false,
      flightActive: false,
      failed: false,
      repositoryStatus: 'ready',
    })).toBe('ready');
  });

  test('reads live session parts so an on-demand fill can upgrade a historical snapshot', () => {
    expect(source).toContain('useSessionParts(messageID, effectiveDirectory, resolvedSessionID || undefined)');
    expect(source).toContain('resolveMessageDisplayFiles(files, [...liveParts, ...fetchedParts])');
  });

  test('marks composer image thumbs so mobile CSS can keep them clippers', () => {
    expect(source).toContain('data-attachment-preview="true"');
  });

  test('keeps message image slots clippers under the mobile overflow-hidden rewrite', () => {
    const mobileCss = readFileSync(join(here, '../../styles/mobile.css'), 'utf-8');
    expect(mobileCss).toContain('[data-message-image-slot="true"]');
    expect(mobileCss).toContain('[data-message-image-slot="true"].overflow-hidden');
  });

  test('keeps a visible square slot for a slim image without a URL', () => {
    expect(source).toContain("const imageFiles = dedupedFileItems.filter(f => f.mime?.startsWith('image/'));");
    expect(source).toContain('relative aspect-square min-w-0 overflow-hidden');
    expect(source).toContain('data-message-image-slot="true"');
    expect(source).toContain("materializationStatus === 'loading'");
    expect(source).toContain("materializationStatus === 'error'");
  });

  test('uses a responsive square photo grid for compact message images', () => {
    expect(source).toContain("imageCount === 1 ? 'grid-cols-1 max-w-24' : 'grid-cols-[repeat(auto-fill,6rem)]'");
    expect(compactDisplaySource).toContain('getMessageImageGridClassName(compactGridImageFiles.length)');
    expect(compactDisplaySource).toContain('<MessageImageCard');
    expect(compactDisplaySource).not.toContain('MessageImageRow');
    expect(compactDisplaySource).not.toContain('h-9 w-9');
  });

  test('materializes once on visibility and supports explicit retry after failure', () => {
    expect(source).toContain('useIntersectionObserver(');
    expect(source).toContain('entries.some((entry) => entry.isIntersecting)');
    expect(source).toContain('if (!retry && autoRequestedRef.current) return;');
    expect(source).toContain('if (materializationFlightRef.current) return;');
    expect(source).toContain('materializeTranscriptMessage(effectiveDirectory, resolvedSessionID, messageID)');
    expect(source).toContain('materializationFailedRef.current = true;');
    expect(source).toContain('onRetry={() => requestImageMaterialization(true)}');
    expect(source).toContain("element.closest('[data-scrollbar=\"chat\"]')");
  });

  test('passes message identity from user and assistant bodies', () => {
    expect(messageBodySource.match(/<MessageFilesDisplay files=\{parts\} messageID=\{messageId\} sessionID=\{sessionId\}/g)).toHaveLength(2);
  });

  test('retains the existing full-image gallery popup', () => {
    expect(source).toContain('gallery: imageGallery');
    expect(source).toContain('const index = fullImageFiles.findIndex');
    expect(source).toContain('onOpen={(source) => handleImageClick(file, source)}');
  });

  test('localizes loading, failure, and retry copy in every locale', () => {
    for (const fileName of localeFiles) {
      const dictionary = readFileSync(join(messageDirectory, fileName), 'utf8');
      expect(dictionary).toContain('chat.fileAttachment.image.loading');
      expect(dictionary).toContain('chat.fileAttachment.image.loadFailed');
      expect(dictionary).toContain('chat.fileAttachment.image.retry');
      expect(dictionary).toContain('chat.fileAttachment.image.loadManually');
      expect(dictionary).toContain('chat.fileAttachment.image.loadManuallyCount');
    }
  });
});

describe('relay image auto-load size gate', () => {
  const relay = 'relay:{"serverId":"srv_123"}';
  const direct = 'direct:url:http://127.0.0.1:4096';
  const oversized = RELAY_IMAGE_AUTO_LOAD_MAX_BYTES + 1;
  const small = 64 * 1024;

  test('filePartImageKnownBytes prefers measured byteSize over declared size', () => {
    expect(filePartImageKnownBytes({ type: 'file', byteSize: 500, size: 1 })).toBe(500);
    expect(filePartImageKnownBytes({ type: 'file', size: 500 })).toBe(500);
    expect(filePartImageKnownBytes({ type: 'file' })).toBeUndefined();
    expect(filePartImageKnownBytes({ type: 'file', size: 0, byteSize: -1 })).toBeUndefined();
  });

  test('isDirectImageUrl classifies URLs that never touch the runtime file stream', () => {
    expect(isDirectImageUrl('data:image/png;base64,AA')).toBe(true);
    expect(isDirectImageUrl('https://example.com/a.png')).toBe(true);
    expect(isDirectImageUrl('blob:https://example.com/x')).toBe(true);
    expect(isDirectImageUrl('file:///tmp/a.png')).toBe(false);
    expect(isDirectImageUrl('/tmp/a.png')).toBe(false);
  });

  test('messageSlimImageManualLoadRequired gates only oversized url-less slim images on relay', () => {
    const slimBig = { type: 'file', mime: 'image/png', slim: true, byteSize: oversized };
    const slimSmall = { type: 'file', mime: 'image/png', slim: true, byteSize: small };
    const slimUnknown = { type: 'file', mime: 'image/png', slim: true };

    expect(messageSlimImageManualLoadRequired(relay, [slimBig])).toBe(true);
    expect(messageSlimImageManualLoadRequired(relay, [slimSmall])).toBe(false);
    expect(messageSlimImageManualLoadRequired(relay, [slimUnknown])).toBe(false);
    expect(messageSlimImageManualLoadRequired(direct, [slimBig])).toBe(false);
  });

  test('filePartImageManualLoadRequired gates only file-stream urls with known oversized bytes', () => {
    const fileBig = { type: 'file', mime: 'image/png', url: 'file:///tmp/big.png', byteSize: oversized };
    const fileSmall = { type: 'file', mime: 'image/png', url: 'file:///tmp/small.png', byteSize: small };
    const dataBig = { type: 'file', mime: 'image/png', url: 'data:image/png;base64,AA', byteSize: oversized };
    const unknown = { type: 'file', mime: 'image/png', url: 'file:///tmp/unknown.png' };

    expect(filePartImageManualLoadRequired(relay, fileBig)).toBe(true);
    expect(filePartImageManualLoadRequired(relay, fileSmall)).toBe(false);
    expect(filePartImageManualLoadRequired(relay, dataBig)).toBe(false);
    expect(filePartImageManualLoadRequired(relay, unknown)).toBe(false);
    expect(filePartImageManualLoadRequired(direct, fileBig)).toBe(false);
  });

  test('renders one click-to-load action per gated image and holds visibility materialization while gated', () => {
    expect(source).toContain('<MessageManualImageLoadGroup images={manualImageLoadItems} onLoad={approveManualImageLoad} />');
    expect(manualImageGroupSource).toContain('onClick={() => onLoad(image.key)}');
    expect(manualImageGroupSource).toContain('data-manual-image-load-group="true"');
    expect(manualImageGroupSource).toContain('data-manual-image-load-item={image.key}');
    expect(source).toContain('hasSlimImage && !slimImageLoadGateActive ? hydrationRootRef : null');
    expect(source).toContain('if (slimImageLoadGateActive) return;');
    expect(source).toContain("t('chat.fileAttachment.image.loadManually')");
    expect(source).toContain('const imageResource = useResolvedImageResource(source ?? \'\', effectiveDirectory);');
  });

  test('keeps MessageImageCard render keys stable across optimistic-to-server part IDs and uses eager decode for direct URLs', () => {
    const pending = { id: 'prt_client_1', type: 'file', mime: 'image/png', filename: 'shot.png', url: 'data:image/png;base64,AA' };
    const authoritative = { id: 'prt_server_9', type: 'file', mime: 'image/png', filename: 'shot.png', url: 'data:image/png;base64,AA' };
    expect(resolveMessageImageCardKey(pending, 0)).toBe('image:shot.png|image/png');
    expect(resolveMessageImageCardKey(authoritative, 0)).toBe('image:shot.png|image/png');
    expect(resolveMessageImageCardKey(authoritative, 1)).toBe('image:shot.png|image/png#1');
    expect(source).toContain("loading={displaySource && isDirectImageUrl(displaySource) ? 'eager' : 'lazy'}");
  });
});
