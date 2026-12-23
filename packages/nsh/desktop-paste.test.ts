import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { PasteEvent } from 'nsh';

const nativeMock = vi.fn(async () => null);
vi.mock('./runtime', () => ({
  native: (...args: unknown[]) => nativeMock(...args),
}));

import {
  deliverAttachmentCitations,
  insertAttachmentCitations,
  reconcileAttachmentCitations,
  removeAttachmentCitation,
} from './composer-attachments';
import { insertNativeReference, type ReferenceDocument } from './composer-references';
import {
  clampPasteSelection,
  DESKTOP_PASTE_IMAGE_ATTACHMENT_MAX_BYTES,
  DESKTOP_PASTE_MAX_BYTES,
  DESKTOP_REMOTE_FILE_MAX_BYTES,
  discardStagedResults,
  formatPastedPathForComposer,
  formatPastedPathsAsPlainText,
  hasPastedFiles,
  hasTooLargePastedFiles,
  insertPastedPaths,
  isRemoteDesktopPasteTarget,
  pastedFilePathFromUri,
  planDesktopPaste,
  resolvePastedSelection,
  shouldReplaceAccompanyingPasteText,
  splicePastedText,
  stagePastedAttachments,
} from './desktop-paste';
import type { Attachment } from './model';

function makePasteEvent(partial: Partial<PasteEvent> = {}): PasteEvent {
  return {
    text: '',
    html: '',
    files: [],
    tooLarge: [],
    uris: [],
    ...partial,
  };
}

function makeFakeFile(name: string, type: string, bytes: Uint8Array, reportedSize?: number): File {
  return {
    name,
    type,
    size: reportedSize ?? bytes.byteLength,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as File;
}

describe('desktop-paste helpers', () => {
  it('detects pasted files, uris, and oversized entries', () => {
    expect(hasPastedFiles(makePasteEvent())).toBe(false);
    expect(hasPastedFiles(makePasteEvent({ uris: ['file:///tmp/a.png'] }))).toBe(true);
    expect(
      hasPastedFiles(
        makePasteEvent({ files: [makeFakeFile('image.png', 'image/png', new Uint8Array([1, 2, 3]))] }),
      ),
    ).toBe(true);
    expect(hasTooLargePastedFiles(makePasteEvent())).toBe(false);
    expect(
      hasTooLargePastedFiles(
        makePasteEvent({ tooLarge: [{ name: 'huge.png', type: 'image/png', size: DESKTOP_PASTE_MAX_BYTES + 1 }] }),
      ),
    ).toBe(true);
  });

  it('replaces path-only and Finder filename text while preserving accompanying prose', () => {
    const file = makeFakeFile('screenshot.png', 'image/png', new Uint8Array([1]));
    expect(
      shouldReplaceAccompanyingPasteText('/tmp/raycast/screenshot.png', { files: [file], uris: [] }),
    ).toBe(true);
    expect(
      shouldReplaceAccompanyingPasteText('file:///Users/demo/Desktop/photo%201.png', {
        files: [],
        uris: ['file:///Users/demo/Desktop/photo%201.png'],
      }),
    ).toBe(true);
    expect(
      shouldReplaceAccompanyingPasteText('photo 1.png', {
        files: [],
        uris: ['file:///Users/demo/Desktop/photo%201.png'],
      }),
    ).toBe(true);
    expect(
      shouldReplaceAccompanyingPasteText('"/tmp/raycast/screenshot.png"', { files: [file], uris: [] }),
    ).toBe(true);
    expect(
      shouldReplaceAccompanyingPasteText("'/Users/demo/Desktop/Screen Shot 1.png'", { files: [file], uris: [] }),
    ).toBe(true);
    expect(
      shouldReplaceAccompanyingPasteText('Please inspect this screenshot', { files: [file], uris: [] }),
    ).toBe(false);
  });

  it('routes non-image files, directories, and oversized local files to path references instead of attachments', () => {
    // Plain text paste inserts text verbatim.
    expect(planDesktopPaste(makePasteEvent({ text: '/tmp/notes.txt' }))).toMatchObject({
      hasFiles: false,
      hasTooLarge: false,
      textToInsert: '/tmp/notes.txt',
      pathsToInsert: [],
    });

    // Non-image files copied in Finder (small code file, PDF, SVG, huge video, archive) become path references, never attachments.
    expect(
      planDesktopPaste(
        makePasteEvent({
          text: 'demo.mp4',
          uris: ['file:///Users/demo/Downloads/demo.mp4'],
          tooLarge: [{ name: 'demo.mp4', type: 'video/mp4', size: 150 * 1024 * 1024 }],
        }),
      ),
    ).toMatchObject({
      hasFiles: false,
      hasTooLarge: false,
      textToInsert: '',
      pathsToInsert: [{ path: '/Users/demo/Downloads/demo.mp4', isDirectory: false }],
      attachFiles: [],
      candidateImageUris: [],
    });

    expect(
      planDesktopPaste(
        makePasteEvent({
          text: 'index.ts\nlogo.svg\nMakefile\nmy-folder',
          uris: [
            'file:///Users/demo/repo/src/index.ts',
            'file:///Users/demo/repo/logo.svg',
            'file:///Users/demo/repo/Makefile',
            'file:///Users/demo/repo/my-folder/',
          ],
        }),
      ),
    ).toMatchObject({
      hasFiles: false,
      hasTooLarge: false,
      textToInsert: '',
      pathsToInsert: [
        { path: '/Users/demo/repo/src/index.ts', isDirectory: false },
        { path: '/Users/demo/repo/logo.svg', isDirectory: false },
        { path: '/Users/demo/repo/Makefile', isDirectory: false },
        { path: '/Users/demo/repo/my-folder/', isDirectory: true },
      ],
    });

    // Oversized raster image copied in Finder falls back to path reference with zero tooLarge error.
    expect(
      planDesktopPaste(
        makePasteEvent({
          text: 'huge.png',
          uris: ['file:///Users/demo/Desktop/huge.png'],
          tooLarge: [{ name: 'huge.png', type: 'image/png', size: DESKTOP_PASTE_MAX_BYTES + 1 }],
        }),
      ),
    ).toMatchObject({
      hasFiles: false,
      hasTooLarge: false,
      textToInsert: '',
      pathsToInsert: [{ path: '/Users/demo/Desktop/huge.png', isDirectory: false }],
      candidateImageUris: [],
    });

    // Raster image File bytes exceeding 20 MiB with matching local URI fall back to path reference.
    const hugePngFile = makeFakeFile(
      'poster.png',
      'image/png',
      new Uint8Array([1]),
      DESKTOP_PASTE_IMAGE_ATTACHMENT_MAX_BYTES + 1,
    );
    expect(
      planDesktopPaste(
        makePasteEvent({
          files: [hugePngFile],
          uris: ['file:///Users/demo/Desktop/poster.png'],
          text: 'poster.png',
        }),
      ),
    ).toMatchObject({
      hasFiles: false,
      hasTooLarge: false,
      textToInsert: '',
      pathsToInsert: [{ path: '/Users/demo/Desktop/poster.png', isDirectory: false }],
      attachFiles: [],
      candidateImageUris: [],
    });

    // Small raster image URI stays a candidate for image attachment (size verified natively).
    expect(
      planDesktopPaste(makePasteEvent({ text: '', uris: ['file:///var/folders/x/shot.png'] })),
    ).toMatchObject({
      hasFiles: true,
      hasTooLarge: false,
      textToInsert: '',
      pathsToInsert: [],
      candidateImageUris: ['file:///var/folders/x/shot.png'],
    });

    // Mixed Finder paste: raster image + PDF + folder splits cleanly into candidateImageUris + pathsToInsert.
    expect(
      planDesktopPaste(
        makePasteEvent({
          text: 'shot.png\nspec.pdf',
          uris: ['file:///Users/demo/Desktop/shot.png', 'file:///Users/demo/Desktop/spec.pdf'],
        }),
      ),
    ).toMatchObject({
      hasFiles: true,
      hasTooLarge: false,
      textToInsert: '',
      pathsToInsert: [{ path: '/Users/demo/Desktop/spec.pdf', isDirectory: false }],
      candidateImageUris: ['file:///Users/demo/Desktop/shot.png'],
    });
  });

  it('preserves clipboard image precedence and only reports tooLarge when no local path fallback exists', () => {
    const png = makeFakeFile('image.png', 'image/png', new Uint8Array([1, 2, 3]));
    // Raycast / clipboard manager image + quoted or unquoted path omits the path text and deduplicates image URI.
    expect(
      planDesktopPaste(
        makePasteEvent({
          files: [png],
          uris: ['file:///tmp/raycast/image.png'],
          text: '"/tmp/raycast/image.png"',
        }),
      ),
    ).toMatchObject({
      hasFiles: true,
      hasTooLarge: false,
      textToInsert: '',
      pathsToInsert: [],
      attachFiles: [png],
      candidateImageUris: [],
    });

    // Image + human prose retains prose.
    expect(
      planDesktopPaste(makePasteEvent({ files: [png], text: 'Please inspect this screenshot' })),
    ).toMatchObject({
      hasFiles: true,
      hasTooLarge: false,
      textToInsert: 'Please inspect this screenshot',
      pathsToInsert: [],
      attachFiles: [png],
    });

    // Pure in-memory oversized image with NO local URI still reports hasTooLarge.
    expect(
      planDesktopPaste(
        makePasteEvent({
          text: '/tmp/huge.png',
          tooLarge: [{ name: 'huge.png', type: 'image/png', size: DESKTOP_PASTE_MAX_BYTES + 1 }],
        }),
      ),
    ).toMatchObject({
      hasFiles: false,
      hasTooLarge: true,
      textToInsert: '',
      pathsToInsert: [],
    });
  });

  it('decodes file:// URIs and formats workspace-relative, absolute, directory, and shell paths', () => {
    expect(pastedFilePathFromUri('file:///Users/demo/My%20Files/spec%201.pdf')).toBe(
      '/Users/demo/My Files/spec 1.pdf',
    );
    expect(pastedFilePathFromUri('file:///C:/Users/demo/notes.txt')).toBe('C:/Users/demo/notes.txt');
    expect(pastedFilePathFromUri('file://fileserver/share/doc.pdf')).toBe('//fileserver/share/doc.pdf');

    expect(
      formatPastedPathForComposer({ path: '/Users/demo/repo/src/app.ts', isDirectory: false }, '/Users/demo/repo'),
    ).toEqual({ kind: 'file', value: 'src/app.ts', label: 'src/app.ts' });
    expect(
      formatPastedPathForComposer({ path: '/Users/demo/Downloads/demo.mp4', isDirectory: false }, '/Users/demo/repo'),
    ).toEqual({ kind: 'file', value: '/Users/demo/Downloads/demo.mp4', label: '/Users/demo/Downloads/demo.mp4' });
    expect(
      formatPastedPathForComposer({ path: '/Users/demo/repo/packages/nsh', isDirectory: true }, '/Users/demo/repo'),
    ).toEqual({ kind: 'directory', value: 'packages/nsh/', label: 'packages/nsh/' });

    expect(
      formatPastedPathsAsPlainText(
        [
          { path: '/Users/demo/My Files/demo.mp4', isDirectory: false },
          { path: '/Users/demo/repo/src/a.ts', isDirectory: false },
        ],
        { shell: true, workspaceDirectory: '/Users/demo/repo' },
      ),
    ).toBe("'/Users/demo/My Files/demo.mp4' src/a.ts");
  });

  it('inserts pasted paths as @path references in normal mode and plain/shell paths otherwise', () => {
    let doc: ReferenceDocument = { text: 'Inspect', references: [] };
    const sel = insertPastedPaths({
      entries: [
        { path: '/Users/demo/repo/src/index.ts', isDirectory: false },
        { path: '/Users/demo/Downloads/big video.mp4', isDirectory: false },
      ],
      selection: { start: 7, end: 7 },
      workspaceDirectory: '/Users/demo/repo',
      insertReference: (candidate, start, end) => {
        doc = insertNativeReference(doc, candidate, start, end);
        return true;
      },
      getDraft: () => doc.text,
      getReferenceCount: () => doc.references.length,
      setDraftText: next => {
        doc = { text: next, references: doc.references };
      },
    });
    expect(doc.text).toBe('Inspect @src/index.ts @/Users/demo/Downloads/big video.mp4 ');
    expect(doc.references.map(r => [r.kind, r.value, r.display])).toEqual([
      ['file', 'src/index.ts', '@src/index.ts'],
      ['file', '/Users/demo/Downloads/big video.mp4', '@/Users/demo/Downloads/big video.mp4'],
    ]);
    expect(sel).toEqual({ start: doc.text.length, end: doc.text.length });

    let shellDraft = 'ls -la';
    const shellSel = insertPastedPaths({
      entries: [{ path: '/Users/demo/My Folder/', isDirectory: true }],
      selection: { start: 6, end: 6 },
      shellMode: true,
      getDraft: () => shellDraft,
      setDraftText: next => {
        shellDraft = next;
      },
    });
    expect(shellDraft).toBe("ls -la '/Users/demo/My Folder/' ");
    expect(shellSel).toEqual({ start: shellDraft.length, end: shellDraft.length });
  });

  it('splices accompanying prose and clamps selections safely', () => {
    expect(splicePastedText('Hi ', 'Look at this', { start: 3, end: 3 })).toEqual({
      text: 'Hi Look at this',
      selection: { start: 15, end: 15 },
    });
    expect(splicePastedText('Hello world', 'Yuri', { start: 6, end: 11 })).toEqual({
      text: 'Hello Yuri',
      selection: { start: 10, end: 10 },
    });
    expect(clampPasteSelection('abc', { start: -2, end: 99 })).toEqual({ start: 0, end: 3 });
    expect(clampPasteSelection('abc', undefined)).toBeUndefined();
  });

  it('deduplicates accompanying image URIs when clipboard already provides image bytes', async () => {
    nativeMock.mockReset();
    nativeMock.mockResolvedValueOnce({ staged: [{ uri: 'local-attachment:1', name: 'image.png', mime: 'image/png' }], fallbackPaths: [] });
    const scope = { hostID: 'host-1', lease: 'lease-1' };
    const png = makeFakeFile('image.png', 'image/png', new Uint8Array([137, 80, 78, 71]));
    const event = makePasteEvent({
      files: [png],
      uris: ['file:///tmp/raycast/screenshot.png', 'file:///tmp/raycast/image.png'],
    });

    const result = await stagePastedAttachments(event, scope);
    expect(nativeMock).toHaveBeenCalledWith('runtime.stagePastedAttachments', {
      expectedHost: scope,
      imageOnlyUris: true,
      imageMaxBytes: DESKTOP_PASTE_IMAGE_ATTACHMENT_MAX_BYTES,
      classifyUris: true,
      files: [{ name: 'image.png', mime: 'image/png', base64: 'iVBORw==' }],
      uris: [],
    });
    expect(result).toEqual({
      staged: [{ uri: 'local-attachment:1', name: 'image.png', mime: 'image/png' }],
      fallbackPaths: [],
    });
  });

  it('wires pasteBehavior="report" on every desktop composer Input so AppKit never inserts raw file paths', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const chatSource = readFileSync(path.join(dir, 'desktop-chat.tsx'), 'utf8');
    const newSessionSource = readFileSync(path.join(dir, 'desktop-new-session.tsx'), 'utf8');
    // Both session and assistant composer Inputs in desktop-chat.tsx use pasteBehavior="report".
    expect(chatSource.match(/pasteBehavior="report"/g)?.length).toBeGreaterThanOrEqual(2);
    expect(newSessionSource.match(/pasteBehavior="report"/g)?.length).toBeGreaterThanOrEqual(1);
  });

  it('computes replacement selection even when no prior onSelectionChange occurred', () => {
    const uriEvent = makePasteEvent({
      text: 'photo.png',
      uris: ['file:///Users/demo/photo.png'],
    });
    expect(resolvePastedSelection('Check photo.png', uriEvent, undefined)).toEqual({
      start: 6,
      end: 15,
    });

    const proseEvent = makePasteEvent({
      text: 'Look at this',
      files: [makeFakeFile('image.png', 'image/png', new Uint8Array([1]))],
    });
    expect(resolvePastedSelection('Hi Look at this', proseEvent, { start: 3, end: 3 })).toEqual({
      start: 15,
      end: 15,
    });
  });

  it('stages only image candidates, falls back on oversized URI errors from older shells, and forwards assistant metadata', async () => {
    nativeMock.mockReset();
    nativeMock.mockResolvedValueOnce({ staged: [{ uri: 'local-attachment:a', name: 'image.png', mime: 'image/png' }], fallbackPaths: [] });
    const scope = { hostID: 'host-1', lease: 'lease-1' };
    const png = makeFakeFile('image.png', 'image/png', new Uint8Array([137, 80, 78, 71]));
    // Non-image URI (extra.pdf) is NOT sent to stagePastedAttachments; it stays in plan.pathsToInsert.
    const event = makePasteEvent({ files: [png], uris: ['file:///tmp/extra.pdf'] });

    await stagePastedAttachments(event, scope);
    expect(nativeMock).toHaveBeenCalledWith('runtime.stagePastedAttachments', {
      expectedHost: scope,
      imageOnlyUris: true,
      imageMaxBytes: DESKTOP_PASTE_IMAGE_ATTACHMENT_MAX_BYTES,
      classifyUris: true,
      files: [{ name: 'image.png', mime: 'image/png', base64: 'iVBORw==' }],
      uris: [],
    });

    // Legacy OTA shell compatibility: if runtime.stagePastedAttachments rejects attachment_too_large
    // for a local image URI, fall back cleanly to fallbackPaths instead of surfacing an error.
    nativeMock.mockReset();
    nativeMock.mockRejectedValueOnce(new Error('attachment_too_large'));
    const hugeImageResult = await stagePastedAttachments(
      makePasteEvent({ uris: ['file:///Users/demo/Desktop/huge.png'] }),
      scope,
    );
    expect(hugeImageResult).toEqual({
      staged: [],
      fallbackPaths: [{ path: '/Users/demo/Desktop/huge.png', isDirectory: false }],
    });

    // Assistant metadata forwarding.
    nativeMock.mockReset();
    nativeMock.mockResolvedValueOnce({ type: 'file', attachmentID: 'att-1' });
    const assistantRes = await stagePastedAttachments(event, scope, { assistantID: 'bot-1', contactGeneration: 4 });
    expect(nativeMock).toHaveBeenCalledWith('runtime.stagePastedAttachments', {
      expectedHost: scope,
      imageOnlyUris: true,
      imageMaxBytes: DESKTOP_PASTE_IMAGE_ATTACHMENT_MAX_BYTES,
      files: [{ name: 'image.png', mime: 'image/png', base64: 'iVBORw==' }],
      uris: [],
      assistantID: 'bot-1',
      contactGeneration: 4,
    });
    expect(assistantRes).toEqual({
      staged: [{ type: 'file', attachmentID: 'att-1' }],
      fallbackPaths: [],
    });
  });

  it('discards only local-attachment URIs when aborting staged paste adoption', () => {
    nativeMock.mockClear();
    const scope = { hostID: 'host-1', lease: 'lease-1' };
    discardStagedResults(
      [
        { uri: 'local-attachment:11111111-1111-4111-8111-111111111111', name: 'image.png' },
        { type: 'file', attachmentID: 'att-1' },
      ],
      scope,
    );
    expect(nativeMock).toHaveBeenCalledTimes(1);
    expect(nativeMock).toHaveBeenCalledWith('runtime.discardStagedAttachment', {
      uri: 'local-attachment:11111111-1111-4111-8111-111111111111',
      expectedHost: scope,
    });
  });
});

describe('desktop attachment citation lifecycle (no unrendered em-space slot)', () => {
  it('inserts clean [image-1.png], expands to uploaded host path on delivery, and syncs deletion', () => {
    const staged: Attachment = {
      kind: 'session',
      uri: 'local-attachment:22222222-2222-4222-8222-222222222222',
      name: 'image.png',
      mime: 'image/png',
    };
    const inserted = insertAttachmentCitations(
      { text: 'Check this', references: [] },
      [],
      [staged],
      { start: 10, end: 10 },
      { includeIconSlot: false },
    );
    expect(inserted.document.text).toBe('Check this [image-1.png] ');
    expect(inserted.files).toHaveLength(1);
    expect(inserted.files[0]?.name).toBe('image-1.png');

    // After relay/local upload to /api/fs/prompt-attachments, citation expands to host path.
    const uploaded: Attachment[] = [
      {
        ...inserted.files[0]!,
        uri: 'file:///tmp/yuri-prompt-attachments/abc/image-1.png',
      },
    ];
    expect(deliverAttachmentCitations(inserted.document.text, uploaded)).toBe(
      'Check this [/tmp/yuri-prompt-attachments/abc/image-1.png] ',
    );

    // Backspace inside `[image-1.png]` deletes the entire citation and drops the attachment.
    const backspaced = inserted.document.text.replace('[image-1.png]', '[image-1.pn]');
    const reconciled = reconcileAttachmentCitations(inserted.document, backspaced, inserted.files);
    expect(reconciled).not.toBeNull();
    expect(reconciled?.text).toBe('Check this ');
    expect(reconciled?.files).toEqual([]);

    // Removing the card removes the inline citation cleanly.
    const removed = removeAttachmentCitation(inserted.document, 'image-1.png');
    expect(removed.text).toBe('Check this ');
  });

  it('keeps paste/pick staging local-only in desktop chat and delegates new-session uploads to optimistic handoff', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const chatSource = readFileSync(path.join(dir, 'desktop-chat.tsx'), 'utf8');
    const newSessionSource = readFileSync(path.join(dir, 'desktop-new-session.tsx'), 'utf8');
    // Desktop chat paste/pick must not pass assistantID to upload eagerly before send.
    expect(chatSource).toContain('await stagePastedAttachments(event, scope, undefined, plan)');
    expect(chatSource).not.toContain('stagePastedAttachments(event, scope, assistantCtx)');
    expect(chatSource).toContain('onContactPreview: stage');
    // Desktop new-session hands off staged local-attachment files to DesktopChat + state.ts instead of blocking on upload.
    expect(newSessionSource).not.toContain("native('runtime.uploadStagedAttachment'");
    expect(newSessionSource).toContain('firstSend: handoff');
  });

  it('stages non-image bytes and local file URIs up to 2 GiB on remote targets instead of inserting unreachable local paths', async () => {
    const mdFile = makeFakeFile('onboarding.md', 'text/markdown', new Uint8Array([35, 32, 72, 105]));
    const withBytesAndUri = makePasteEvent({
      files: [mdFile],
      uris: ['file:///Users/demo/Library/Containers/com.tencent.WeWorkMac/onboarding.md'],
      text: 'onboarding.md',
    });

    // Local session keeps local path reference precedence.
    expect(planDesktopPaste(withBytesAndUri, { remote: false })).toMatchObject({
      hasFiles: false,
      attachFiles: [],
      candidateFileUris: [],
      pathsToInsert: [{ path: '/Users/demo/Library/Containers/com.tencent.WeWorkMac/onboarding.md', isDirectory: false }],
    });

    // Remote session keeps substantive clipboard bytes for upload and drops the unreachable local URI.
    expect(planDesktopPaste(withBytesAndUri, { remote: true })).toMatchObject({
      hasFiles: true,
      hasTooLarge: false,
      attachFiles: [mdFile],
      pathsToInsert: [],
      candidateImageUris: [],
      candidateFileUris: [],
      remote: true,
    });

    // Finder URI-only non-image files (e.g. .zip) stage from disk via candidateFileUris on remote targets.
    const zipUri = 'file:///Users/demo/Downloads/%E5%BD%92%E6%A1%A3%207.zip';
    const uriOnly = makePasteEvent({
      uris: [zipUri],
      text: '归档 7.zip',
    });
    const uriPlan = planDesktopPaste(uriOnly, { remote: true });
    expect(uriPlan).toMatchObject({
      hasFiles: true,
      hasTooLarge: false,
      attachFiles: [],
      candidateImageUris: [],
      candidateFileUris: [zipUri],
      pathsToInsert: [],
      remote: true,
    });

    // Oversized clipboard entries (>25 MiB, <=2 GiB) with a matching local file:// URI stage via URI on remote targets.
    const largeZipBytes = 500 * 1024 * 1024;
    expect(
      planDesktopPaste(
        makePasteEvent({
          uris: [zipUri],
          tooLarge: [{ name: '归档 7.zip', type: 'application/zip', size: largeZipBytes }],
          text: '归档 7.zip',
        }),
        { remote: true },
      ),
    ).toMatchObject({
      hasFiles: true,
      hasTooLarge: false,
      attachFiles: [],
      candidateFileUris: [zipUri],
      pathsToInsert: [],
    });

    // Files exceeding 2 GiB report tooLarge on remote targets instead of falling back to unreachable local paths.
    const hugeMd = makeFakeFile('huge.md', 'text/markdown', new Uint8Array([1]), DESKTOP_REMOTE_FILE_MAX_BYTES + 1);
    expect(
      planDesktopPaste(
        makePasteEvent({ files: [hugeMd], uris: ['file:///Users/demo/huge.md'], text: 'huge.md' }),
        { remote: true },
      ),
    ).toMatchObject({
      hasFiles: false,
      hasTooLarge: true,
      attachFiles: [],
      candidateFileUris: [],
      pathsToInsert: [],
    });

    // stagePastedAttachments forwards imageOnlyUris: false and fileMaxBytes: 2 GiB for remote plans.
    const scope = { hostID: 'host-remote', lease: 'lease-r' };
    nativeMock.mockReset();
    nativeMock.mockResolvedValueOnce({
      staged: [{ uri: 'local-attachment:22222222-2222-4222-8222-222222222222', name: '归档 7.zip', mime: 'application/zip' }],
      fallbackPaths: [],
    });
    const staged = await stagePastedAttachments(uriOnly, scope, undefined, uriPlan);
    expect(nativeMock).toHaveBeenCalledWith('runtime.stagePastedAttachments', {
      expectedHost: scope,
      imageOnlyUris: false,
      fileMaxBytes: DESKTOP_REMOTE_FILE_MAX_BYTES,
      classifyUris: true,
      files: [],
      uris: [zipUri],
    });
    expect(staged.staged).toHaveLength(1);
    expect(staged.fallbackPaths).toEqual([]);

    // Remote target detection includes Hub remote targets, SSH, Relay, and non-loopback direct URLs.
    expect(isRemoteDesktopPasteTarget({ id: 'local', url: 'http://127.0.0.1:3456', transport: 'direct' }, undefined)).toBe(false);
    expect(isRemoteDesktopPasteTarget({ id: 'desktop-fixture', url: 'http://127.0.0.1:3456', transport: 'direct' }, undefined)).toBe(false);
    expect(isRemoteDesktopPasteTarget({ id: 'ssh:box', url: 'http://127.0.0.1:43456', transport: 'ssh', sshHostId: 'box' }, undefined)).toBe(true);
    expect(isRemoteDesktopPasteTarget({ id: 'relay-1', url: 'https://relay.example', transport: 'relay' }, undefined)).toBe(true);
    expect(isRemoteDesktopPasteTarget({ id: 'office', url: 'http://10.0.0.5:3456', transport: 'direct' }, undefined)).toBe(true);
    expect(isRemoteDesktopPasteTarget({ id: 'local', url: 'http://127.0.0.1:3456', transport: 'direct' }, { hostId: 'h1' })).toBe(true);
  });

  it('truncates pasted images and remote files against remaining maxAttachments slots', () => {
    const images = Array.from({ length: 5 }, (_, i) =>
      makeFakeFile(`shot-${i + 1}.png`, 'image/png', new Uint8Array([1, 2, 3])),
    );
    const partial = planDesktopPaste(makePasteEvent({ files: images }), { maxAttachments: 2 });
    expect(partial.hasFiles).toBe(true);
    expect(partial.truncated).toBe(true);
    expect(partial.attachFiles.map(f => f.name)).toEqual(['shot-1.png', 'shot-2.png']);

    const full = planDesktopPaste(makePasteEvent({ files: images }), { maxAttachments: 0 });
    expect(full.hasFiles).toBe(false);
    expect(full.truncated).toBe(true);
    expect(full.attachFiles).toEqual([]);
    expect(full.pathsToInsert).toEqual([]);

    const remoteUris = Array.from({ length: 4 }, (_, i) => `file:///Users/demo/file-${i + 1}.pdf`);
    const remotePlan = planDesktopPaste(makePasteEvent({ uris: remoteUris }), { remote: true, maxAttachments: 2 });
    expect(remotePlan.hasFiles).toBe(true);
    expect(remotePlan.truncated).toBe(true);
    expect(remotePlan.candidateFileUris).toEqual(remoteUris.slice(0, 2));
    expect(remotePlan.pathsToInsert).toEqual([]);
  });
});
