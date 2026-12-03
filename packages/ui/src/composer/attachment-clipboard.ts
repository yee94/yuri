/**
 * Composer copy/cut keeps the attachments behind `[filename]` citations so
 * pasting that text into another composer re-attaches them. Plain-text
 * clipboard data cannot carry file bytes, so the stash lives in memory and is
 * only honored when the pasted text is exactly what was copied.
 */
import { stripComposerTriggerIconSlot } from '@/composer/inline-visual';
import { findAttachmentCitationRanges, isInlineAttachmentCitation } from '@/composer/inline-attachment-sync';
import type { AttachedFile } from '@/stores/types/sessionTypes';

interface CopiedAttachments {
    text: string;
    files: AttachedFile[];
}

let copied: CopiedAttachments | null = null;

const normalizeClipboardText = (text: string): string => text.replace(/\r\n?/g, '\n');
const normalizeFilenameKey = (filename: string): string => filename.trim().toLowerCase();

export const stashCopiedAttachments = (plainText: string, attachedFiles: readonly AttachedFile[]): void => {
    copied = null;
    const candidates = attachedFiles.filter(isInlineAttachmentCitation);
    if (candidates.length === 0) return;

    const ranges = findAttachmentCitationRanges(plainText, candidates.map((file) => file.filename));
    if (ranges.length === 0) return;

    const cited = new Set(ranges.map((range) => (
        normalizeFilenameKey(stripComposerTriggerIconSlot(plainText.slice(range.start + 1, range.end - 1)))
    )));
    const files = candidates.filter((file) => cited.has(normalizeFilenameKey(file.filename)));
    if (files.length > 0) copied = { text: normalizeClipboardText(plainText), files };
};

export const getCopiedAttachmentsForPaste = (pastedText: string): AttachedFile[] => (
    copied && copied.text === normalizeClipboardText(pastedText) ? copied.files : []
);

/** Bytes for a copied attachment: the live File when it has content, else its URL. */
export const resolveCopiedAttachmentFile = async (attachment: AttachedFile, filename: string): Promise<File | null> => {
    const type = attachment.mimeType || attachment.file.type;
    if (attachment.file.size > 0) {
        return new File([attachment.file], filename, { type, lastModified: attachment.file.lastModified });
    }
    const url = [attachment.dataUrl, attachment.serverPath].find((value) => (
        typeof value === 'string' && /^(?:data:|blob:|https?:)/i.test(value)
    ));
    if (!url) return null;
    try {
        const response = await fetch(url);
        if (!response.ok) return null;
        const blob = await response.blob();
        return new File([blob], filename, { type: type || blob.type });
    } catch {
        return null;
    }
};
