import { stripLeadingFrontmatter } from '../markdown/frontmatter';

/**
 * Client-side text sanitization for TTS output.
 * Removes markdown, URLs, file paths, and other non-speakable content.
 * Applied as a fallback when server-side summarization is skipped.
 */
export function sanitizeForTTS(text: string, preserveParagraphs = false): string {
    if (!text) return '';
    return stripLeadingFrontmatter(text)
        // Remove fenced code blocks entirely (multi-line code is unreadable),
        // but keep inline-code CONTENT and only strip the backticks: agents
        // routinely inline meaningful words ("You are on `main`").
        .replace(/```[\s\S]*?```/g, '')
        .replace(/`([^`\n]*)`/g, '$1')
        // Remove inline images before URL and punctuation cleanup.
        .replace(/!\[(?:\\.|[^\]\\])*\]\((?:\\.|[^()\\]|\((?:\\.|[^()\\])*\))*\)/g, ' ')
        // Remove markdown formatting
        .replace(/[*_~#]/g, '')
        // Remove URLs
        .replace(/https?:\/\/[^\s]+/g, '')
        // Remove absolute file paths (leading slash, one or more segments).
        // Deliberately NOT matching interword slashes: "iOS/Android" and
        // "origin/main" are speech, not paths.
        .replace(/(^|\s)\/(?:[\w.-]+\/)*[\w.-]+/g, '$1')
        // Treat remaining slash separators as word boundaries, never spoken syntax.
        .replace(/[/／]+/g, ' ')
        // Remove shell-like patterns
        .replace(/^\s*[$#>]\s*/gm, '')
        // Remove markdown table separator rows and horizontal rule / divider lines
        .replace(/^[ \t]*\|?(?:[ \t]*:?-{1,}:?[ \t]*\|)+[ \t]*:?-{1,}:?[ \t]*\|?[ \t]*$/gm, '')
        .replace(/^[ \t]*\|[ \t]*:?-{1,}:?[ \t]*\|[ \t]*$/gm, '')
        .replace(/^[ \t]*(?:[-=*_\u2014\u2015\u2500\u2501\u2550\u00b7\u2022][ \t]*){3,}$/gm, '')
        // Remove brackets and special chars
        .replace(/[[\]{}()<>|&;]/g, ' ')
        .replace(/\\/g, '')
        // Collapse whitespace
        .replace(/\s+/g, (space) => preserveParagraphs && /\n\s*\n/.test(space) ? '\n\n' : ' ')
        .trim();
}
