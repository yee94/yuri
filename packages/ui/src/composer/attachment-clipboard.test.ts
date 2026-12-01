import { describe, expect, test } from 'vitest';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import {
    getCopiedAttachmentsForPaste,
    resolveCopiedAttachmentFile,
    stashCopiedAttachments,
} from './attachment-clipboard';

const attached = (filename: string, content = 'x'): AttachedFile => ({
    id: filename,
    file: new File([content], filename, { type: 'image/png' }),
    dataUrl: '',
    mimeType: 'image/png',
    filename,
    size: content.length,
    source: 'local',
});

describe('attachment clipboard', () => {
    test('returns only the attachments cited by the copied text', () => {
        const shot = attached('shot.png');
        stashCopiedAttachments('[shot.png] 这个图片这样', [shot, attached('other.png')]);
        expect(getCopiedAttachmentsForPaste('[shot.png] 这个图片这样')).toEqual([shot]);
    });

    test('matches reserved-slot citations and CRLF clipboard text', () => {
        const shot = attached('shot.png');
        stashCopiedAttachments('[\u2003shot.png]\nhi', [shot]);
        expect(getCopiedAttachmentsForPaste('[shot.png]\r\nhi')).toEqual([]);
        stashCopiedAttachments('[shot.png]\nhi', [shot]);
        expect(getCopiedAttachmentsForPaste('[shot.png]\r\nhi')).toEqual([shot]);
    });

    test('ignores unrelated clipboard text and copies without citations', () => {
        const shot = attached('shot.png');
        stashCopiedAttachments('[shot.png]', [shot]);
        expect(getCopiedAttachmentsForPaste('something else')).toEqual([]);
        stashCopiedAttachments('plain text', [shot]);
        expect(getCopiedAttachmentsForPaste('plain text')).toEqual([]);
    });

    test('rebuilds the file with the citation filename', async () => {
        const file = await resolveCopiedAttachmentFile(attached('shot.png', 'abc'), 'shot.png');
        expect(file?.name).toBe('shot.png');
        expect(file?.size).toBe(3);
    });
});
