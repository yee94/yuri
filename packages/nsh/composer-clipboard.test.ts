import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyComposerPaste,
  applyComposerPasteFromChange,
  clearComposerClipboardForTest,
  rememberComposerSnapshot,
  stashCopiedMessageForComposer,
  stashComposerCopy,
} from './composer-clipboard';
import { buildInlineChips } from './composer-inline-chips';
import { validateNativeReferences, type NativeReference } from './composer-references';
import type { Attachment } from './model';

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
});
