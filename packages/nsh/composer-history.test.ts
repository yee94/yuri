import { afterEach, describe, expect, it } from 'vitest';
import {
  clearComposerHistoryForTest,
  createComposerEditHistory,
  isAttachmentUriInComposerHistory,
} from './composer-history';
import type { NativeReference } from './composer-references';
import type { Attachment } from './model';

const imageA: Attachment = {
  uri: 'local-attachment:11111111-1111-4111-8111-111111111111',
  name: 'image-1.png',
  mime: 'image/png',
};

const agentRef = (start: number): NativeReference => ({
  kind: 'agent',
  value: 'reviewer',
  label: 'reviewer',
  display: '@reviewer',
  start,
  end: start + '@reviewer'.length,
});

afterEach(() => {
  clearComposerHistoryForTest();
});

describe('composer-history', () => {
  it('treats attachment/reference chip insertions and deletions as discrete undoable steps', () => {
    let t = 1000;
    const history = createComposerEditHistory({ now: () => t });

    history.sync({ text: '', references: [], files: [] });
    expect(history.canUndo()).toBe(false);

    // Paste image chip.
    t += 50;
    history.sync({ text: ' [image-1.png] ', references: [], files: [imageA] });
    expect(history.canUndo()).toBe(true);

    // Backspace trailing space, then atomic chip deletion right after (within coalesce window!).
    t += 50;
    history.sync({ text: ' [image-1.png]', references: [], files: [imageA] });
    t += 50;
    history.sync({ text: '', references: [], files: [] });

    // 1st Undo immediately brings back the image chip & attachment (did NOT coalesce with space delete).
    const firstUndo = history.undo();
    expect(firstUndo).toEqual({
      text: ' [image-1.png]',
      references: [],
      files: [imageA],
      caret: 14,
    });
    expect(history.canRedo()).toBe(true);

    // Redo removes it again.
    const redone = history.redo();
    expect(redone).toEqual({
      text: '',
      references: [],
      files: [],
      caret: 0,
    });

    // Undo again brings it back.
    expect(history.undo()?.files).toEqual([imageA]);

    // 2nd Undo restores trailing space, 3rd Undo undoes the initial image paste.
    expect(history.undo()?.text).toBe(' [image-1.png] ');
    expect(history.undo()).toEqual({ text: '', references: [], files: [], caret: 0 });
    expect(history.canUndo()).toBe(false);

    history.dispose();
  });

  it('coalesces contiguous plain typing within coalesceMs and breaks on pause, newline, or caret jump', () => {
    let t = 1000;
    const history = createComposerEditHistory({ coalesceMs: 600, now: () => t });

    history.sync({ text: '', references: [], files: [] });
    t += 100;
    history.sync({ text: 'h', references: [], files: [] });
    t += 100;
    history.sync({ text: 'he', references: [], files: [] });
    t += 100;
    history.sync({ text: 'hel', references: [], files: [] });

    // Pause > 600ms starts a new undo group.
    t += 700;
    history.sync({ text: 'hel ', references: [], files: [] });
    t += 100;
    history.sync({ text: 'hel w', references: [], files: [] });

    // Caret jump into middle breaks coalescing even within 600ms.
    t += 100;
    history.sync({ text: 'hXel w', references: [], files: [] });

    expect(history.undo()).toMatchObject({ text: 'hel w', caret: 5 });
    expect(history.undo()).toMatchObject({ text: 'hel', caret: 3 });
    expect(history.undo()).toMatchObject({ text: '', caret: 0 });
    expect(history.canUndo()).toBe(false);

    // Redo replays all 3 steps cleanly.
    expect(history.redo()).toMatchObject({ text: 'hel', caret: 3 });
    expect(history.redo()).toMatchObject({ text: 'hel w', caret: 5 });
    expect(history.redo()).toMatchObject({ text: 'hXel w', caret: 2 });
    expect(history.canRedo()).toBe(false);

    history.dispose();
  });

  it('retains staged local-attachment URIs in past/future stacks until reset or dispose', () => {
    const history = createComposerEditHistory();
    history.sync({ text: '', references: [], files: [] });
    history.sync({ text: '@reviewer [image-1.png]', references: [agentRef(0)], files: [imageA] });
    // Still current (not in past/future yet).
    expect(isAttachmentUriInComposerHistory(imageA.uri)).toBe(false);

    // Delete everything: imageA moves to `past` so drafts.ts flush keeps the staged file alive.
    history.sync({ text: '', references: [], files: [] });
    expect(isAttachmentUriInComposerHistory(imageA.uri)).toBe(true);

    // Undo restores imageA to current (not in past/future).
    const undone = history.undo();
    expect(undone?.files).toEqual([imageA]);
    expect(undone?.references).toEqual([agentRef(0)]);
    expect(isAttachmentUriInComposerHistory(imageA.uri)).toBe(false);

    // Undo again moves imageA into `future` (redoable!), still retained!
    expect(history.undo()?.text).toBe('');
    expect(isAttachmentUriInComposerHistory(imageA.uri)).toBe(true);

    // Reset (e.g. send or switch session) releases retention.
    history.reset({ text: '', references: [], files: [] });
    expect(isAttachmentUriInComposerHistory(imageA.uri)).toBe(false);

    // Dispose also releases retention.
    history.sync({ text: '[image-1.png]', references: [], files: [imageA] });
    history.sync({ text: '', references: [], files: [] });
    expect(isAttachmentUriInComposerHistory(imageA.uri)).toBe(true);
    history.dispose();
    expect(isAttachmentUriInComposerHistory(imageA.uri)).toBe(false);
  });

  it('bounds stack depth to maxEntries', () => {
    const history = createComposerEditHistory({ maxEntries: 3, coalesceMs: 0 });
    history.sync({ text: '0', references: [], files: [] });
    history.sync({ text: '1', references: [], files: [] });
    history.sync({ text: '2', references: [], files: [] });
    history.sync({ text: '3', references: [], files: [] });
    history.sync({ text: '4', references: [], files: [] });

    expect(history.undo()?.text).toBe('3');
    expect(history.undo()?.text).toBe('2');
    expect(history.undo()?.text).toBe('1');
    expect(history.undo()).toBeNull();
    history.dispose();
  });
});
