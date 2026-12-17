import type { Part } from '@/lib/opencode/v2-types';
import { stripComposerTriggerIconSlot } from '../../../composer/inline-visual';

const IMAGE_FILENAME_PATTERN = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|heic|heif|tiff?)$/i;
const PROMPT_ATTACHMENT_HASH_IMAGE_PATTERN = /(?:^|[\\/])(?:yuri-)?prompt-attachments[\\/](?:[0-9a-f]{2}[\\/])?[0-9a-f]{64}(\.(?:png|jpe?g|gif|webp|svg|avif|bmp|heic|heif|tiff?))$/i;
const ATTACHMENT_REMINDER_PATTERN = /<system-reminder>\s*Attachment ("(?:[^"\\\r\n]|\\.)*"): ("(?:[^"\\\r\n]|\\.)*")/g;
const PRIVATE_VAR_PREFIX = /^\/private(?=\/var\/)/i;

const isAbsoluteCitationPath = (value: string): boolean => (
    value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
);

const isImageFilePart = (filename: string, mime?: string): boolean => (
    Boolean(mime?.startsWith('image/')) || IMAGE_FILENAME_PATTERN.test(filename)
);

const readFilePartName = (part: Part): string => {
    const candidate = part as { filename?: unknown; name?: unknown };
    const filename = typeof candidate.filename === 'string' ? candidate.filename.trim() : '';
    if (filename) return filename;
    return typeof candidate.name === 'string' ? candidate.name.trim() : '';
};

const normalizePathKey = (value: string): string => value.trim().replaceAll('\\', '/').toLowerCase();

const pathExtension = (value: string): string => {
    const match = /\.([a-z0-9]+)$/i.exec(value.trim());
    return match ? match[1]!.toLowerCase() : '';
};

const extractFilePathFromUri = (raw: string): string | undefined => {
    const value = raw.trim();
    if (!value) return undefined;
    if (/^file:[/]{2}/i.test(value)) {
        try {
            let rest = value.slice('file://'.length);
            if (/^localhost\//i.test(rest)) rest = rest.slice('localhost'.length);
            const decoded = decodeURIComponent(rest).replace(/^\/(?=[A-Za-z]:\/)/, '');
            if (decoded && !/[[\]\r\n]/.test(decoded)) return decoded;
        } catch {
            return undefined;
        }
        return undefined;
    }
    const serveMatch = /(?:^|\/)api\/fs\/serve\?([^#]+)/i.exec(value);
    if (serveMatch) {
        for (const entry of serveMatch[1]!.split('&')) {
            const eq = entry.indexOf('=');
            if (eq < 0 || entry.slice(0, eq) !== 'path') continue;
            try {
                const decoded = decodeURIComponent(entry.slice(eq + 1).replace(/\+/g, ' '));
                if (decoded && !/[[\]\r\n]/.test(decoded)) return decoded;
            } catch {
                return undefined;
            }
        }
        return undefined;
    }
    if (isAbsoluteCitationPath(value) && !/[[\]\r\n]/.test(value)) return value;
    return undefined;
};

const readFilePartPath = (part: Part): string | undefined => {
    const candidate = part as { url?: unknown; uri?: unknown; source?: { type?: unknown; uri?: unknown } };
    for (const raw of [candidate.url, candidate.uri, candidate.source?.uri]) {
        if (typeof raw !== 'string') continue;
        const extracted = extractFilePathFromUri(raw);
        if (extracted) return extracted;
    }
    return undefined;
};

const pathLookupKeys = (rawPath: string): string[] => {
    const normalized = normalizePathKey(rawPath);
    if (!normalized) return [];
    if (PRIVATE_VAR_PREFIX.test(normalized)) return [normalized, normalized.slice('/private'.length)];
    if (normalized.startsWith('/var/')) return [normalized, `/private${normalized}`];
    return [normalized];
};

const isMentionedInText = (text: string, filePath: string | undefined, filename: string): boolean => {
    if (text.includes(`[${filename}]`) || text.includes(`[\u2003${filename}]`)) return true;
    if (!filePath || !text.includes('@')) return false;
    const segments = filePath.replaceAll('\\', '/').replace(/\/+$/, '').split('/').filter(Boolean);
    for (let index = 0; index < segments.length; index += 1) {
        const suffix = segments.slice(index).join('/');
        if (text.includes(`@${suffix}`)) return true;
    }
    return false;
};

/** Build citation icon hints from sibling file parts on the same user message. */
export const buildCitationIconsFromParts = (
    parts: readonly Part[] | undefined,
): Map<string, 'image' | 'attachment'> => {
    const icons = new Map<string, 'image' | 'attachment'>();
    if (!parts || parts.length === 0) return icons;

    for (const part of parts) {
        if (part.type !== 'file') continue;
        const filename = readFilePartName(part);
        if (!filename) continue;
        const key = filename.toLowerCase();
        const mime = typeof part.mime === 'string' ? part.mime : undefined;
        icons.set(key, isImageFilePart(filename, mime) ? 'image' : 'attachment');
    }

    return icons;
};

const collectAbsoluteImageCitations = (text: string): string[] => {
    const citations: string[] = [];
    let cursor = 0;
    while (cursor < text.length) {
        const start = text.indexOf('[', cursor);
        if (start === -1) break;
        const end = text.indexOf(']', start + 1);
        if (end === -1) break;
        if (text[end + 1] === '(') {
            cursor = end + 1;
            continue;
        }
        const filename = stripComposerTriggerIconSlot(text.slice(start + 1, end)).trim();
        if (isAbsoluteCitationPath(filename) && IMAGE_FILENAME_PATTERN.test(filename)) {
            citations.push(filename);
        }
        cursor = end + 1;
    }
    return citations;
};

const nextFallbackImageName = (ext: string, used: Set<string>): string => {
    for (let index = 1; index < Number.MAX_SAFE_INTEGER; index += 1) {
        const candidate = `image-${index}${ext}`;
        const prefix = `image-${index}.`;
        let taken = used.has(candidate.toLowerCase());
        if (!taken) {
            for (const existing of used) {
                if (existing.startsWith(prefix)) {
                    taken = true;
                    break;
                }
            }
        }
        if (!taken) {
            used.add(candidate.toLowerCase());
            return candidate;
        }
    }
    return `image${ext}`;
};

/**
 * Map durable `[/abs/hash.png]` citations back to the short file-part
 * filename so sent-message chips stay `[image-1.png]`.
 */
export const buildCitationHintsFromParts = (
    parts: readonly Part[] | undefined,
    text?: string,
): {
    icons: Map<string, 'image' | 'attachment'>;
    displayNames: Map<string, string>;
} => {
    const icons = buildCitationIconsFromParts(parts);
    const displayNames = new Map<string, string>();
    if (!text) return { icons, displayNames };

    const pathCitations = collectAbsoluteImageCitations(text);
    if (pathCitations.length === 0) return { icons, displayNames };

    type ImagePartEntry = { filename: string; path?: string; matched: boolean };
    const imageEntries: ImagePartEntry[] = [];
    const byPath = new Map<string, ImagePartEntry>();
    const reminderByPath = new Map<string, string>();

    for (const part of parts ?? []) {
        if (part.type === 'text') {
            const rawText = (part as { text?: unknown }).text;
            if (typeof rawText !== 'string' || !rawText.includes('<system-reminder>')) continue;
            ATTACHMENT_REMINDER_PATTERN.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = ATTACHMENT_REMINDER_PATTERN.exec(rawText)) !== null) {
                try {
                    const name = String(JSON.parse(match[1]!)).trim();
                    const reminderPath = String(JSON.parse(match[2]!)).trim();
                    if (!name || !reminderPath) continue;
                    for (const key of pathLookupKeys(reminderPath)) {
                        if (!reminderByPath.has(key)) reminderByPath.set(key, name);
                    }
                } catch {
                    // Ignore malformed reminder payloads.
                }
            }
            continue;
        }
        if (part.type !== 'file') continue;
        const filename = readFilePartName(part);
        if (!filename) continue;
        const mime = typeof part.mime === 'string' ? part.mime : undefined;
        if (!isImageFilePart(filename, mime)) continue;
        const filePath = readFilePartPath(part);
        const entry: ImagePartEntry = { filename, path: filePath, matched: false };
        imageEntries.push(entry);
        if (filePath) {
            for (const key of pathLookupKeys(filePath)) {
                if (!byPath.has(key)) byPath.set(key, entry);
            }
        }
    }

    const assign = (citation: string, filename: string) => {
        const key = citation.toLowerCase();
        displayNames.set(key, filename);
        icons.set(key, 'image');
    };

    // Deduplicate path citations while preserving first-seen order.
    const uniqueCitations: string[] = [];
    const seenKeys = new Set<string>();
    for (const citation of pathCitations) {
        const key = citation.toLowerCase();
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        uniqueCitations.push(citation);
    }

    // Pass 1: exact path / alias match against file parts and oversized attachment reminders.
    const unmatchedCitations: string[] = [];
    for (const citation of uniqueCitations) {
        let resolved: string | undefined;
        for (const lookup of pathLookupKeys(citation)) {
            const entry = byPath.get(lookup);
            if (entry) {
                entry.matched = true;
                resolved = entry.filename;
                break;
            }
            const reminded = reminderByPath.get(lookup);
            if (reminded) {
                resolved = reminded;
                break;
            }
        }
        if (resolved) {
            assign(citation, resolved);
        } else {
            unmatchedCitations.push(citation);
        }
    }

    // Pass 2: positional fallback against remaining uncited image parts (e.g. inline data: URIs).
    if (unmatchedCitations.length > 0) {
        const uncitedImages = imageEntries.filter(
            (entry) => !entry.matched && !isMentionedInText(text, entry.path, entry.filename),
        );
        const stillUnmatched: string[] = [];
        if (uncitedImages.length === 1 && imageEntries.length === 1) {
            for (const citation of unmatchedCitations) assign(citation, uncitedImages[0]!.filename);
        } else {
            for (const citation of unmatchedCitations) {
                if (uncitedImages.length === 0) {
                    stillUnmatched.push(citation);
                    continue;
                }
                const ext = pathExtension(citation);
                let index = ext ? uncitedImages.findIndex((entry) => pathExtension(entry.filename) === ext) : -1;
                if (index < 0) index = 0;
                const chosen = uncitedImages.splice(index, 1)[0];
                if (chosen) assign(citation, chosen.filename);
                else stillUnmatched.push(citation);
            }
        }

        // Pass 3: never leak raw 64-hex Yuri temp prompt-attachment hash names when metadata is absent.
        if (stillUnmatched.length > 0) {
            const usedNames = new Set<string>([
                ...icons.keys(),
                ...Array.from(displayNames.values(), (name) => name.toLowerCase()),
            ]);
            for (const citation of stillUnmatched) {
                const hashMatch = PROMPT_ATTACHMENT_HASH_IMAGE_PATTERN.exec(citation);
                if (!hashMatch) continue;
                const ext = hashMatch[1]!.toLowerCase();
                assign(citation, nextFallbackImageName(ext, usedNames));
            }
        }
    }

    return { icons, displayNames };
};
