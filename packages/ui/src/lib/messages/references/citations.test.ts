import { describe, expect, it } from 'vitest';
import type { Part } from '@/lib/opencode/v2-types';
import { buildCitationHintsFromParts, buildCitationIconsFromParts } from './citations';
import { buildMessageReferenceParts } from './detect';

const hashA = 'a043931c7e9f7b33121775f6c32ea95ca5354e41a09f34fe8f2ddf09a984bcc8';
const hashB = '42a370dd6c10a5431b37dc8874942221fc0a680fa0d62bf8526cd4ed13862403';

describe('buildCitationHintsFromParts', () => {
    it('maps OpenCode 2 file parts using `name` (not only `filename`) back to composer labels', () => {
        const hashPath = `/var/folders/5l/tlc/T/yuri-prompt-attachments/${hashA}.png`;
        const text = `[${hashPath}] 定位看看这个更新错误是什么`;
        const parts = [
            {
                id: 'p1',
                sessionID: 's1',
                messageID: 'm1',
                type: 'file',
                name: 'image-1.png',
                mime: 'image/png',
                source: { type: 'uri', uri: `file:///private${hashPath}` },
            } as unknown as Part,
        ];

        const hints = buildCitationHintsFromParts(parts, text);
        expect(hints.displayNames.get(hashPath.toLowerCase())).toBe('image-1.png');
        expect(hints.icons.get(hashPath.toLowerCase())).toBe('image');

        const decorated = buildMessageReferenceParts(text, {
            citationIcons: hints.icons,
            citationDisplayNames: hints.displayNames,
        });
        expect(decorated?.[0]).toMatchObject({
            type: 'reference',
            decoration: { kind: 'image', label: 'image-1.png', icon: 'file-image' },
        });
    });

    it('matches exact URIs and /api/fs/serve paths before positional fallback, even with @file.png mentions or reordered citations', () => {
        const pathA = `/tmp/yuri-prompt-attachments/${hashA}.png`;
        const pathB = `/tmp/yuri-prompt-attachments/${hashB}.jpg`;
        const text = `看 @assets/logo.png 再对比 [${pathB}] 和 [${pathA}] 以及重复 [${pathB}]`;
        const parts = [
            {
                id: 'f0',
                sessionID: 's1',
                messageID: 'm1',
                type: 'file',
                name: 'logo.png',
                mime: 'image/png',
                source: { type: 'uri', uri: 'file:///repo/assets/logo.png' },
            } as unknown as Part,
            {
                id: 'f1',
                sessionID: 's1',
                messageID: 'm1',
                type: 'file',
                name: 'image-1.png',
                mime: 'image/png',
                url: `/api/fs/serve?path=${encodeURIComponent(pathA)}`,
            } as unknown as Part,
            {
                id: 'f2',
                sessionID: 's1',
                messageID: 'm1',
                type: 'file',
                name: 'photo.jpg',
                mime: 'image/jpeg',
                source: { type: 'inline' },
            } as unknown as Part,
        ];

        const hints = buildCitationHintsFromParts(parts, text);
        expect(hints.displayNames.get(pathA.toLowerCase())).toBe('image-1.png');
        expect(hints.displayNames.get(pathB.toLowerCase())).toBe('photo.jpg');
    });

    it('resolves oversized attachment system-reminder paths and falls back to short image-N names for unnamed Yuri hash paths', () => {
        const reminderPath = `/var/folders/5l/tlc/T/yuri-prompt-attachments/${hashA}.png`;
        const unnamedHashPath = `/var/folders/5l/tlc/T/yuri-prompt-attachments/${hashB}.png`;
        const text = `[${reminderPath}] [${unnamedHashPath}] [/Users/me/Desktop/diagram.png]`;
        const parts = [
            {
                id: 't1',
                sessionID: 's1',
                messageID: 'm1',
                type: 'text',
                text: `${text}\n<system-reminder>\nAttachment "big-shot.png": ${JSON.stringify(reminderPath)}\nRead or process this file with tools as needed; its contents are not included in the message.\n</system-reminder>`,
            } as unknown as Part,
        ];

        const hints = buildCitationHintsFromParts(parts, text);
        expect(hints.displayNames.get(reminderPath.toLowerCase())).toBe('big-shot.png');
        expect(hints.displayNames.get(unnamedHashPath.toLowerCase())).toBe('image-1.png');
        expect(hints.displayNames.has('/users/me/desktop/diagram.png')).toBe(false);
    });

    it('reads non-image OpenCode 2 `name` fields in buildCitationIconsFromParts', () => {
        const icons = buildCitationIconsFromParts([
            { id: 'f1', sessionID: 's1', messageID: 'm1', type: 'file', name: 'report.pdf', mime: 'application/pdf' } as unknown as Part,
        ]);
        expect(icons.get('report.pdf')).toBe('attachment');
    });
});
