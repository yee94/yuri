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
import {
  clampPasteSelection,
  DESKTOP_PASTE_MAX_BYTES,
  discardStagedResults,
  hasPastedFiles,
  hasTooLargePastedFiles,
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

function makeFakeFile(name: string, type: string, bytes: Uint8Array): File {
  return {
    name,
    type,
    size: bytes.byteLength,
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

  it('plans pasteBehavior=report actions matching Electron clipboard image precedence', () => {
    const png = makeFakeFile('image.png', 'image/png', new Uint8Array([1, 2, 3]));
    // Plain text paste inserts text verbatim (including plain path text without image bytes).
    expect(planDesktopPaste(makePasteEvent({ text: '/tmp/notes.txt' }))).toEqual({
      hasFiles: false,
      hasTooLarge: false,
      textToInsert: '/tmp/notes.txt',
    });
    // macOS file-url image paste with empty text never inserts a path.
    expect(
      planDesktopPaste(makePasteEvent({ text: '', uris: ['file:///var/folders/x/shot.png'] })),
    ).toEqual({
      hasFiles: true,
      hasTooLarge: false,
      textToInsert: '',
    });
    // Raycast / clipboard manager image + quoted or unquoted path omits the path text.
    expect(
      planDesktopPaste(
        makePasteEvent({
          files: [png],
          uris: ['file:///tmp/raycast/image.png'],
          text: '"/tmp/raycast/image.png"',
        }),
      ),
    ).toEqual({
      hasFiles: true,
      hasTooLarge: false,
      textToInsert: '',
    });
    // Image + human prose retains prose.
    expect(
      planDesktopPaste(makePasteEvent({ files: [png], text: 'Please inspect this screenshot' })),
    ).toEqual({
      hasFiles: true,
      hasTooLarge: false,
      textToInsert: 'Please inspect this screenshot',
    });
    // Oversized image with accompanying path omits the path text.
    expect(
      planDesktopPaste(
        makePasteEvent({
          text: '/tmp/huge.png',
          tooLarge: [{ name: 'huge.png', type: 'image/png', size: DESKTOP_PASTE_MAX_BYTES + 1 }],
        }),
      ),
    ).toEqual({
      hasFiles: false,
      hasTooLarge: true,
      textToInsert: '',
    });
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
    nativeMock.mockClear();
    const scope = { hostID: 'host-1', lease: 'lease-1' };
    const png = makeFakeFile('image.png', 'image/png', new Uint8Array([137, 80, 78, 71]));
    const event = makePasteEvent({
      files: [png],
      uris: ['file:///tmp/raycast/screenshot.png', 'file:///tmp/raycast/image.png'],
    });

    await stagePastedAttachments(event, scope);
    expect(nativeMock).toHaveBeenCalledWith('runtime.stagePastedAttachments', {
      expectedHost: scope,
      files: [{ name: 'image.png', mime: 'image/png', base64: 'iVBORw==' }],
      uris: [],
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

  it('stages pasted files with base64 and forwards assistant contact metadata when present', async () => {
    nativeMock.mockClear();
    const scope = { hostID: 'host-1', lease: 'lease-1' };
    const png = makeFakeFile('image.png', 'image/png', new Uint8Array([137, 80, 78, 71]));
    const event = makePasteEvent({ files: [png], uris: ['file:///tmp/extra.pdf'] });

    await stagePastedAttachments(event, scope);
    expect(nativeMock).toHaveBeenCalledWith('runtime.stagePastedAttachments', {
      expectedHost: scope,
      files: [{ name: 'image.png', mime: 'image/png', base64: 'iVBORw==' }],
      uris: ['file:///tmp/extra.pdf'],
    });

    nativeMock.mockClear();
    await stagePastedAttachments(event, scope, { assistantID: 'bot-1', contactGeneration: 4 });
    expect(nativeMock).toHaveBeenCalledWith('runtime.stagePastedAttachments', {
      expectedHost: scope,
      files: [{ name: 'image.png', mime: 'image/png', base64: 'iVBORw==' }],
      uris: ['file:///tmp/extra.pdf'],
      assistantID: 'bot-1',
      contactGeneration: 4,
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
    expect(chatSource).toContain('await stagePastedAttachments(event, scope)');
    expect(chatSource).not.toContain('stagePastedAttachments(event, scope, assistantCtx)');
    expect(chatSource).toContain('onContactPreview: stage');
    // Desktop new-session hands off staged local-attachment files to DesktopChat + state.ts instead of blocking on upload.
    expect(newSessionSource).not.toContain("native('runtime.uploadStagedAttachment'");
    expect(newSessionSource).toContain('firstSend: handoff');
  });
});
