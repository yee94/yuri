import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyComposerPaste,
  applyComposerPasteFromChange,
  clearComposerClipboardForTest,
  forgetAttachmentUriFromComposerClipboard,
  isAttachmentUriInComposerClipboard,
  rememberComposerSnapshot,
  rememberSentMessageSnapshot,
  stashCopiedMessageForComposer,
  stashComposerCopy,
} from './composer-clipboard';
import { deliverAttachmentCitations } from './composer-attachments';
import { buildInlineChips } from './composer-inline-chips';
import { compileNativeReferences, snapSelectionToChips, validateNativeReferences, type NativeReference } from './composer-references';
import { decorateNativeMessageDocument, nativeMessageReferenceContext } from './message-references';
import { messageFrom, type Attachment } from './model';
import { nativeMessageEntry } from './transcript-body-model';

const imageA: Attachment = { uri: 'file:///tmp/a.png', name: 'image-1.png', mime: 'image/png' };
const imageB: Attachment = { uri: 'file:///tmp/b.png', name: 'image-1.png', mime: 'image/png' };

const refAt = (
  text: string,
  kind: NativeReference['kind'],
  value: string,
  label: string,
  extra?: Partial<NativeReference>,
): NativeReference => {
  const display = `@${label}`;
  const start = text.indexOf(display);
  if (start < 0) throw new Error(`Missing ${display} in ${text}`);
  return { kind, value, label, display, start, end: start + display.length, ...extra };
};

beforeEach(() => {
  clearComposerClipboardForTest();
});

describe('composer cross-dialog chip copy/paste', () => {
  it('preserves all reference chips and attachment citations on select-all copy and paste into another composer', () => {
    const sourceText = '[image-1.png] @general @Prev Chat @review @src/a.ts @docs/ 看看这个';
    const scopeA = { host: 'h', draft: 'ses_a', directory: '/repo' };
    const sourceRefs: NativeReference[] = [
      refAt(sourceText, 'agent', 'general', 'general', { scope: scopeA }),
      refAt(sourceText, 'session', 'ses_prev', 'Prev Chat', { directory: '/repo', scope: scopeA }),
      refAt(sourceText, 'skill', 'review', 'review', { scope: scopeA }),
      refAt(sourceText, 'file', 'src/a.ts', 'src/a.ts', { scope: scopeA }),
      refAt(sourceText, 'directory', 'docs/', 'docs/', { scope: scopeA }),
    ];

    stashComposerCopy(sourceText, sourceRefs, [imageA], { start: 0, end: sourceText.length });

    const pasted = applyComposerPaste(
      { text: '先看 ', references: [], files: [], selection: { start: 3, end: 3 } },
      sourceText,
      { includeIconSlot: false },
    );
    expect(pasted).not.toBeNull();
    expect(pasted!.text).toBe(`先看 ${sourceText}`);
    expect(pasted!.files).toEqual([imageA]);
    expect(pasted!.references.map(r => [r.kind, r.value, r.display])).toEqual([
      ['agent', 'general', '@general'],
      ['session', 'ses_prev', '@Prev Chat'],
      ['skill', 'review', '@review'],
      ['file', 'src/a.ts', '@src/a.ts'],
      ['directory', 'docs/', '@docs/'],
    ]);
    // Source scope must be stripped so target session adopts its own scope cleanly.
    expect(pasted!.references.every(r => r.scope === undefined)).toBe(true);
    expect(validateNativeReferences({ text: pasted!.text, references: pasted!.references })).toHaveLength(5);
    expect(buildInlineChips({
      references: pasted!.references,
      text: pasted!.text,
      attachments: pasted!.files,
      textLength: pasted!.text.length,
      colors: { primary: '#4c9df3', skill: '#ff8800' },
    }).map(c => c.kind)).toEqual(['attachment', 'agent', 'session', 'skill', 'file', 'directory']);
  });

  it('recovers chips via recent snapshot even when user copies via menu bar without Cmd+C keyPress', () => {
    const draftText = '请 @general 帮我看 [\u2003image-1.png] 细节';
    const refs: NativeReference[] = [refAt(draftText, 'agent', 'general', 'general')];
    rememberComposerSnapshot('draft:session-a', draftText, refs, [imageA]);

    // Pasting the whole text (even with \u2003 stripped and CRLF) restores both chips.
    const full = applyComposerPaste(
      { text: '', references: [], files: [], selection: { start: 0, end: 0 } },
      '请 @general 帮我看 [image-1.png] 细节',
      { includeIconSlot: false },
    );
    expect(full).not.toBeNull();
    expect(full!.references.map(r => r.value)).toEqual(['general']);
    expect(full!.files).toEqual([imageA]);

    // Copying only plain prose from the same draft must NOT attach unrelated chips.
    const plainOnly = applyComposerPaste(
      { text: '', references: [], files: [], selection: { start: 0, end: 0 } },
      '帮我看',
      { includeIconSlot: false },
    );
    expect(plainOnly).toBeNull();
  });

  it('renames colliding pasted attachments and shifts trailing reference offsets accurately', () => {
    const sourceText = '[image-1.png] ask @general';
    const sourceRefs: NativeReference[] = [refAt(sourceText, 'agent', 'general', 'general')];
    stashComposerCopy(sourceText, sourceRefs, [imageA]);

    // Target already owns a different `image-1.png`.
    const pasted = applyComposerPaste(
      { text: '[image-1.png] ', references: [], files: [imageB], selection: { start: 14, end: 14 } },
      sourceText,
      { includeIconSlot: false },
    );
    expect(pasted).not.toBeNull();
    expect(pasted!.text).toBe('[image-1.png] [image-2.png] ask @general');
    expect(pasted!.files.map(f => [f.name, f.uri])).toEqual([
      ['image-1.png', imageB.uri],
      ['image-2.png', imageA.uri],
    ]);
    expect(validateNativeReferences({ text: pasted!.text, references: pasted!.references })).toHaveLength(1);
    expect(pasted!.text.slice(pasted!.references[0]!.start, pasted!.references[0]!.end)).toBe('@general');
  });

  it('restores sent-message copy button payloads and canonical tokens when pasted into another dialog', () => {
    stashCopiedMessageForComposer('[skill:review] @general', {
      text: '@review @general',
      references: [
        { kind: 'skill', value: 'review', label: 'review', display: '@review', start: 0, end: 7 },
        { kind: 'agent', value: 'general', label: 'general', display: '@general', start: 8, end: 16 },
      ],
      files: [],
    });
    const fromCopyBtn = applyComposerPaste(
      { text: '', references: [], files: [], selection: { start: 0, end: 0 } },
      '[skill:review] @general',
      { includeIconSlot: false },
    );
    expect(fromCopyBtn?.text).toBe('@review @general');
    expect(fromCopyBtn?.references.map(r => r.kind)).toEqual(['skill', 'agent']);

    // Unstashed canonical paste still materializes [skill:x] and @session:id.
    clearComposerClipboardForTest();
    const canonical = applyComposerPaste(
      { text: '', references: [], files: [], selection: { start: 0, end: 0 } },
      'Run [skill:deploy] with @session:ses_9',
      { sessions: [{ id: 'ses_9', title: 'Release Notes' }] },
    );
    expect(canonical?.text).toBe('Run @deploy with @Release Notes');
    expect(canonical?.references.map(r => [r.kind, r.value])).toEqual([
      ['skill', 'deploy'],
      ['session', 'ses_9'],
    ]);
  });

  it('supports onChange-based mobile paste while bailing out on single-character typing', () => {
    const sourceText = '@general [image-1.png]';
    stashComposerCopy(sourceText, [refAt(sourceText, 'agent', 'general', 'general')], [imageA]);

    expect(applyComposerPasteFromChange({ text: 'a', references: [], files: [] }, 'ab')).toBeNull();
    const pasted = applyComposerPasteFromChange(
      { text: '看 ', references: [], files: [] },
      `看 ${sourceText}`,
      { includeIconSlot: true },
    );
    expect(pasted).not.toBeNull();
    expect(pasted!.text).toBe('看 @general [\u2003image-1.png]');
    expect(pasted!.references.map(r => r.value)).toEqual(['general']);
    expect(pasted!.files).toEqual([imageA]);
  });

  it('collapses long plain-text pastes into a paste chip that expands on send', () => {
    const pastedLabel = (index: number, count: number) => `Pasted text #${index} · ${count} characters`;
    const long = `line one\r\n${'x'.repeat(2200)}`;
    const first = applyComposerPaste(
      { text: 'see', references: [], files: [], selection: { start: 3, end: 3 } },
      long,
      { pastedTextLabel: pastedLabel },
    );
    expect(first).not.toBeNull();
    expect(first!.references).toHaveLength(1);
    expect(first!.references[0]).toMatchObject({ kind: 'paste', label: `Pasted text #1 · ${2200 + 9} characters`, display: `[Pasted text #1 · ${2200 + 9} characters]` });
    expect(first!.references[0]!.value).toBe(`line one\n${'x'.repeat(2200)}`);
    expect(first!.text).toBe(`see ${first!.references[0]!.display} `);
    expect(validateNativeReferences({ text: first!.text, references: first!.references })).toHaveLength(1);
    expect(first!.references[0]!.display).toBe(`[${first!.references[0]!.label}]`);
    expect(buildInlineChips({ references: first!.references, textLength: first!.text.length, colors: { primary: '#112233', skill: '#445566' } }))
      .toEqual([{ start: 4, end: first!.references[0]!.end, kind: 'paste', icon: 'file', color: '#112233' }]);

    const second = applyComposerPaste(
      { text: first!.text, references: first!.references, files: [], selection: { start: first!.text.length, end: first!.text.length } },
      long,
      { pastedTextLabel: pastedLabel },
    );
    expect(second!.references.map(r => r.label.slice(0, 15))).toEqual(['Pasted text #1 ', 'Pasted text #2 ']);

    const scope = { host: 'h', draft: 'd', directory: '/repo' };
    expect(compileNativeReferences({ text: first!.text, references: first!.references, scope }, scope)).toEqual({ text: `see ${first!.references[0]!.value} ` });

    expect(applyComposerPaste({ text: '', references: [], files: [], selection: { start: 0, end: 0 } }, long)).toBeNull();
    expect(applyComposerPaste({ text: '', references: [], files: [], selection: { start: 0, end: 0 } }, 'short', { pastedTextLabel: pastedLabel })).toBeNull();
    expect(applyComposerPaste({ text: '', references: [], files: [], selection: { start: 0, end: 0 } }, 'x'.repeat(2000), { pastedTextLabel: pastedLabel })).toBeNull();
  });

  it('restores sent-message text selection (full or partial) with original image names, attachments, and @ references', () => {
    const hashPath = `/var/folders/5l/tlc/T/yuri-prompt-attachments/${'a'.repeat(64)}.png`;
    const file: Attachment = { uri: `file:///private${hashPath}`, name: 'shot.png', mime: 'image/png' };
    const restoredText = '[\u2003shot.png] 让 @explore 帮我看 @review';
    const restoredRefs: NativeReference[] = [
      refAt(restoredText, 'agent', 'explore', 'explore'),
      refAt(restoredText, 'skill', 'review', 'review'),
    ];
    rememberSentMessageSnapshot('sent:m1', `[${hashPath}] 让 @explore 帮我看 [skill:review]`, {
      text: restoredText,
      references: restoredRefs,
      files: [file],
    });

    // Partial selection from the sent bubble includes the raw path citation + @explore, excluding @review.
    const partial = applyComposerPaste(
      { text: '', references: [], files: [], selection: { start: 0, end: 0 } },
      `[${hashPath}] 让 @explore 帮我看`,
      { includeIconSlot: false },
    );
    expect(partial).not.toBeNull();
    expect(partial!.text).toBe('[shot.png] 让 @explore 帮我看');
    expect(partial!.files).toEqual([file]);
    expect(partial!.references.map(r => [r.kind, r.value])).toEqual([['agent', 'explore']]);
    expect(validateNativeReferences({ text: partial!.text, references: partial!.references })).toHaveLength(1);
  });

  it('materializes unstashed Yuri prompt-attachment image paths into short chips + file attachments across restarts, and round-trips cleanly on re-send', () => {
    const hashA = `/var/folders/5l/tlc/T/yuri-prompt-attachments/${'a'.repeat(64)}.png`;
    const hashB = `/var/folders/5l/tlc/T/yuri-prompt-attachments/${'b'.repeat(64)}.png`;
    const pastedText = `[${hashA}] 看看这个 [skill:review] 和 [${hashB}]`;

    // Even with completely empty clipboard history (e.g. after restart), Yuri temp hash paths restore as short chips.
    const first = applyComposerPaste(
      { text: '', references: [], files: [], selection: { start: 0, end: 0 } },
      pastedText,
      { includeIconSlot: false },
    );
    expect(first).not.toBeNull();
    expect(first!.text).toBe('[image-1.png] 看看这个 @review 和 [image-2.png]');
    expect(first!.files).toEqual([
      { uri: `file://${hashA}`, name: 'image-1.png', mime: 'image/png' },
      { uri: `file://${hashB}`, name: 'image-2.png', mime: 'image/png' },
    ]);
    expect(first!.references.map(r => [r.kind, r.value, r.display])).toEqual([['skill', 'review', '@review']]);
    expect(validateNativeReferences({ text: first!.text, references: first!.references })).toHaveLength(1);

    // Pasting the same path again into the same composer deduplicates without creating a second attachment.
    const deduped = applyComposerPaste(
      { text: first!.text, references: first!.references, files: first!.files, selection: { start: first!.text.length, end: first!.text.length } },
      ` 再看 [${hashA}]`,
      { includeIconSlot: false },
    );
    expect(deduped).not.toBeNull();
    expect(deduped!.text).toBe('[image-1.png] 看看这个 @review 和 [image-2.png] 再看 [image-1.png]');
    expect(deduped!.files).toHaveLength(2);

    // Re-sending expands back to the durable host paths, and the OpenCode 2 echo displays `image-1.png` / `image-2.png` again.
    const delivered = deliverAttachmentCitations(first!.text, first!.files);
    expect(delivered).toBe(`[${hashA}] 看看这个 @review 和 [${hashB}]`);
    const echoed = messageFrom({
      id: 'm-re-sent',
      type: 'user',
      text: delivered,
      files: first!.files.map(f => ({ name: f.name, mime: f.mime, source: { type: 'uri', uri: f.kind === 'contact' ? '' : f.uri } })),
    })!;
    const entry = nativeMessageEntry(echoed);
    const doc = decorateNativeMessageDocument(
      { blocks: [{ type: 'paragraph', content: [{ type: 'text', text: echoed.text }] }] },
      nativeMessageReferenceContext(entry.sourceParts ?? entry.parts, echoed.text),
    );
    const serialized = JSON.stringify(doc);
    expect(serialized).toContain('"label":"image-1.png"');
    expect(serialized).toContain('"label":"image-2.png"');
    expect(serialized).not.toContain(`"label":"${'a'.repeat(64)}.png"`);
    expect(serialized).not.toContain(`"label":"${'b'.repeat(64)}.png"`);

    // Never auto-attach arbitrary non-prompt-attachment paths or traversal paths.
    expect(applyComposerPaste({ text: '', references: [], files: [], selection: { start: 0, end: 0 } }, '[/etc/passwd] [/tmp/yuri-prompt-attachments/../secret.png]')).toBeNull();
  });

  it('tracks explicit copy/cut staged attachment URIs so drafts do not discard them prematurely', () => {
    const localImg: Attachment = { uri: 'local-attachment:11111111-1111-4111-8111-111111111111', name: 'image-1.png', mime: 'image/png' };
    expect(isAttachmentUriInComposerClipboard(localImg.uri)).toBe(false);
    stashComposerCopy('[image-1.png] hi', [], [localImg]);
    expect(isAttachmentUriInComposerClipboard(localImg.uri)).toBe(true);
    stashComposerCopy('plain text only', [], []);
    expect(isAttachmentUriInComposerClipboard(localImg.uri)).toBe(false);
  });

  it('preserves image chips and staged attachments across macOS menu Cut/Clear/Edit without onKeyPress', () => {
    const localImg: Attachment = { kind: 'session', uri: 'local-attachment:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'image-1.png', mime: 'image/png' };
    rememberComposerSnapshot('draft:session-a', '[image-1.png] 帮我看看', [], [localImg]);

    // Simulate macOS Cmd+A + Cmd+X (AppKit Edit menu Cut never emits onKeyPress, then clears the source draft).
    rememberComposerSnapshot('draft:session-a', '', [], []);
    expect(isAttachmentUriInComposerClipboard(localImg.uri)).toBe(true);

    const pasted = applyComposerPaste(
      { text: '', references: [], files: [], selection: { start: 0, end: 0 } },
      '[image-1.png] 帮我看看',
      { includeIconSlot: false },
    );
    expect(pasted).not.toBeNull();
    expect(pasted!.text).toBe('[image-1.png] 帮我看看');
    expect(pasted!.files).toEqual([localImg]);

    // Explicit card removal drops archived retention without breaking an active explicit copy.
    forgetAttachmentUriFromComposerClipboard(localImg.uri);
    expect(isAttachmentUriInComposerClipboard(localImg.uri)).toBe(false);
  });

  it('prefers newer composer snapshots over stale explicitCopy with the same text and handles whitespace padding', () => {
    const oldImg: Attachment = { kind: 'session', uri: 'local-attachment:11111111-1111-4111-8111-111111111111', name: 'image-1.png', mime: 'image/png' };
    const newImg: Attachment = { kind: 'session', uri: 'local-attachment:22222222-2222-4222-8222-222222222222', name: 'image-1.png', mime: 'image/png' };

    stashComposerCopy('[image-1.png] ', [], [oldImg]);
    rememberComposerSnapshot('draft:session-newer', '[image-1.png] ', [], [newImg]);

    const pasted = applyComposerPaste(
      { text: '', references: [], files: [], selection: { start: 0, end: 0 } },
      '[image-1.png] ',
      { includeIconSlot: false },
    );
    expect(pasted?.files).toEqual([newImg]);

    // Trimmed whitespace tolerance preserves pasted leading/trailing whitespace and restores the chip.
    const padded = applyComposerPaste(
      { text: '', references: [], files: [], selection: { start: 0, end: 0 } },
      '\n[image-1.png]\n',
      { includeIconSlot: false },
    );
    expect(padded?.text).toBe('\n[image-1.png]\n');
    expect(padded?.files).toEqual([newImg]);
  });

  it('drops replaced target attachments when select-all paste overwrites an existing image chip', () => {
    rememberComposerSnapshot('draft:source', '[image-1.png] new', [], [imageA]);
    const replaced = applyComposerPaste(
      { text: '[image-1.png] old', references: [], files: [imageB], selection: { start: 0, end: 17 } },
      '[image-1.png] new',
      { includeIconSlot: false },
    );
    expect(replaced).not.toBeNull();
    expect(replaced!.text).toBe('[image-1.png] new');
    expect(replaced!.files).toEqual([imageA]);
  });
});

describe('chip caret snapping', () => {
  const chips = [{ start: 4, end: 10 }];
  it('moves a collapsed caret to the chip edge in its travel direction', () => {
    expect(snapSelectionToChips(chips, { start: 5, end: 5 }, { start: 4, end: 4 })).toEqual({ start: 10, end: 10 });
    expect(snapSelectionToChips(chips, { start: 9, end: 9 }, { start: 10, end: 10 })).toEqual({ start: 4, end: 4 });
    expect(snapSelectionToChips(chips, { start: 6, end: 6 })).toEqual({ start: 4, end: 4 });
    expect(snapSelectionToChips(chips, { start: 8, end: 8 })).toEqual({ start: 10, end: 10 });
  });
  it('leaves valid carets alone and widens ranges to whole chips', () => {
    expect(snapSelectionToChips(chips, { start: 4, end: 4 })).toBeNull();
    expect(snapSelectionToChips(chips, { start: 10, end: 10 })).toBeNull();
    expect(snapSelectionToChips(chips, { start: 2, end: 12 })).toBeNull();
    expect(snapSelectionToChips(chips, { start: 6, end: 12 })).toEqual({ start: 4, end: 12 });
    expect(snapSelectionToChips(chips, { start: 0, end: 7 })).toEqual({ start: 0, end: 10 });
  });
});
