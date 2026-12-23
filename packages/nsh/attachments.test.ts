import { expect, it } from 'vitest';
import {
  MAX_DRAFT_ATTACHMENTS,
  MAX_INLINE_HOST_FILE_BYTES,
  MAX_INLINE_IMAGE_BYTES,
  appendPromptAttachmentReminders,
  attachmentFrom,
  clampAttachmentsToLimit,
  contactSendParts,
  extractPickedAttachmentBatch,
  filePathFromUri,
  isImagePromptAttachment,
  isOversizedHostFileReference,
  isOversizedImageAttachment,
  partitionSessionPromptFiles,
  pickedAttachmentFrom,
  promptAttachmentReferenceReminder,
  remainingAttachmentSlots,
  sameAttachmentValue,
  sessionFiles,
} from './attachments';
import { stripSystemReminders } from '../ui/src/lib/systemReminder';

const owner = { hostID: 'host', target: { kind: 'assistant' as const, id: 'bot' } };
const descriptor = { type: 'file', attachmentID: 'att_one', sha256: 'a'.repeat(64), size: 2, mime: 'image/png', filename: 'a.png', generation: 3 };
it('keeps exact contact owner and frozen wire while session files remain backward compatible', () => {
  const file = pickedAttachmentFrom(descriptor, owner);
  expect(contactSendParts([file], owner)).toEqual([descriptor]);
  expect(file).not.toHaveProperty('uri');
  expect(() => attachmentFrom(file, { ...owner, hostID: 'other' })).toThrow('owner_mismatch');
  expect(() => attachmentFrom(file, { ...owner, target: { ...owner.target, id: 'other' } })).toThrow('owner_mismatch');
  expect(() => sessionFiles([file])).toThrow('invalid_session_attachment');
  const session = { uri: 'file:///host/a', name: 'a', mime: 'text/plain' };
  expect(attachmentFrom(session, { ...owner, target: { kind: 'session', id: 's' } })).toEqual(session);
  expect(sessionFiles([session])).toEqual([{ uri: session.uri, name: session.name }]);
  expect(() => contactSendParts([session], owner)).toThrow();
  expect(sameAttachmentValue(file, { ...file, sha256: 'b'.repeat(64) })).toBe(false);
  expect(contactSendParts([file], { ...owner, contactGeneration: 3 })).toEqual([descriptor]);
  expect(() => contactSendParts([file], { ...owner, contactGeneration: 4 })).toThrow('generation_conflict');
  expect(sameAttachmentValue(file, { ...file, generation: 4 })).toBe(false);
});
it('fails closed on malformed/new hybrid descriptors and enforces the contact turn byte budget', () => {
  for (const extra of [{ type: 'image' }, { size: true }, { size: 0 }, { sha256: 'no' }, { filename: '../a' }, { mime: 'image/png\r\nHeader: x' }, { uri: 'file:///host/private' }, ...[undefined, true, null, [], '3', -1, 0.5, Number.MAX_SAFE_INTEGER + 1].map(generation => ({ generation }))]) {
    expect(() => pickedAttachmentFrom({ ...descriptor, ...extra }, owner)).toThrow();
  }
  const large = pickedAttachmentFrom({ ...descriptor, size: 25 * 1024 * 1024 }, owner);
  expect(() => contactSendParts([large, large, large], owner)).toThrow('budget_exceeded');
  expect(() => attachmentFrom({ uri: 'file:///host/a', name: 'a', mime: 'text/plain', attachmentID: 'att_one' }, { ...owner, target: { kind: 'session', id: 's' } })).toThrow();
});
it('aligns inline 20 MiB image threshold and <system-reminder> fallback with Electron', () => {
  expect(MAX_INLINE_IMAGE_BYTES).toBe(20 * 1024 * 1024);
  expect(filePathFromUri('file:///tmp/my%20shot.png')).toBe('/tmp/my shot.png');
  expect(filePathFromUri('file:///C:/Users/demo/shot.png')).toBe('C:/Users/demo/shot.png');
  expect(isImagePromptAttachment({ mime: 'image/png', name: 'a.bin' })).toBe(true);
  expect(isImagePromptAttachment({ mime: 'application/octet-stream', name: 'photo.HEIC' })).toBe(true);
  expect(isImagePromptAttachment({ mime: 'text/plain', name: 'notes.txt' })).toBe(false);

  expect(isOversizedImageAttachment({ mime: 'image/png', name: 'exact.png', size: MAX_INLINE_IMAGE_BYTES })).toBe(false);
  expect(isOversizedImageAttachment({ mime: 'image/png', name: 'big.png', size: MAX_INLINE_IMAGE_BYTES + 1 })).toBe(true);
  expect(isOversizedImageAttachment({ mime: 'image/png', name: 'bad.png', size: -1 })).toBe(true);
  expect(isOversizedImageAttachment({ mime: 'image/png', name: 'unknown.png' })).toBe(false);
  expect(isOversizedImageAttachment({ mime: 'application/pdf', name: 'big.pdf', size: MAX_INLINE_IMAGE_BYTES + 1 })).toBe(false);
  expect(isOversizedHostFileReference({ name: 'small.ts', size: MAX_INLINE_HOST_FILE_BYTES })).toBe(false);
  expect(isOversizedHostFileReference({ name: 'video.mp4', size: MAX_INLINE_HOST_FILE_BYTES + 1 })).toBe(true);
  expect(isOversizedHostFileReference({ name: 'shot.png', size: MAX_INLINE_IMAGE_BYTES })).toBe(false);
  expect(isOversizedHostFileReference({ name: 'huge.png', size: MAX_INLINE_IMAGE_BYTES + 1 })).toBe(true);

  const reminder = promptAttachmentReferenceReminder({ uri: 'file:///tmp/big.png', name: '</system-reminder>.png' });
  expect(reminder.match(/<\/system-reminder>/g)).toHaveLength(1);
  expect(reminder).toContain('\\u003c/system-reminder>.png');
  expect(reminder).toContain('"/tmp/big.png"');

  const partitioned = partitionSessionPromptFiles([
    { uri: 'file:///tmp/small.png', name: 'small.png' },
    { uri: 'file:///tmp/huge.png', name: 'huge.png', referenceOnly: true },
  ]);
  expect(partitioned.files).toEqual([{ uri: 'file:///tmp/small.png', name: 'small.png' }]);
  expect(partitioned.reminders).toHaveLength(1);
  const body = appendPromptAttachmentReminders('look at these', partitioned.reminders);
  expect(body).toContain('/tmp/huge.png');
  expect(stripSystemReminders(body)).toBe('look at these');
});

it('allows staged local-attachment drafts for assistants while keeping arbitrary URIs and unsent parts blocked', () => {
  const staged = { uri: 'local-attachment:11111111-1111-4111-8111-111111111111', name: 'shot.png', mime: 'image/png' };
  expect(attachmentFrom(staged, owner)).toEqual(staged);
  expect(pickedAttachmentFrom(staged, owner)).toEqual(staged);
  expect(() => attachmentFrom({ ...staged, uri: 'file:///tmp/shot.png' }, owner)).toThrow('invalid_session_attachment');
  expect(() => attachmentFrom({ ...staged, attachmentID: 'att_hybrid' }, owner)).toThrow('invalid_session_attachment');
  expect(() => contactSendParts([staged], owner)).toThrow();
});

it('enforces the 10-attachment draft limit and unpacks truncated/incomplete pick envelopes', () => {
  expect(MAX_DRAFT_ATTACHMENTS).toBe(10);
  expect(remainingAttachmentSlots(0)).toBe(10);
  expect(remainingAttachmentSlots(7)).toBe(3);
  expect(remainingAttachmentSlots(10)).toBe(0);
  expect(remainingAttachmentSlots(33)).toBe(0);

  expect(clampAttachmentsToLimit(7, ['a', 'b', 'c', 'd', 'e'])).toEqual({
    accepted: ['a', 'b', 'c'],
    dropped: ['d', 'e'],
    truncated: true,
  });
  expect(clampAttachmentsToLimit(10, ['a'])).toEqual({
    accepted: [],
    dropped: ['a'],
    truncated: true,
  });
  expect(clampAttachmentsToLimit(4, ['a', 'b'])).toEqual({
    accepted: ['a', 'b'],
    dropped: [],
    truncated: false,
  });

  expect(extractPickedAttachmentBatch({ attachments: ['x'], truncated: true })).toEqual({
    items: ['x'],
    truncated: true,
    incomplete: false,
  });
  expect(extractPickedAttachmentBatch({ attachments: ['x'], incomplete: true, truncated: true })).toEqual({
    items: ['x'],
    truncated: true,
    incomplete: true,
  });
  expect(extractPickedAttachmentBatch(['x'])).toEqual({
    items: ['x'],
    truncated: false,
    incomplete: false,
  });
});
