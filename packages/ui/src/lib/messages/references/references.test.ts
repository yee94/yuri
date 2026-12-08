import { describe, expect, test } from 'bun:test';
import type { Part } from '@/lib/opencode/v2-types';
import {
    buildCitationHintsFromParts,
    buildMessageReferenceParts,
    detectMessageReferences,
    hasMessageReferenceHint,
    messageReferenceTriggerIconSpec,
    toComposerHighlightRanges,
    tokenizeMessageReferences,
} from './index';

describe('hasMessageReferenceHint', () => {
    test('rejects plain prose without reference markers', () => {
        expect(hasMessageReferenceHint('hello world')).toBe(false);
    });

    test('accepts slash, bracket, and mention markers', () => {
        expect(hasMessageReferenceHint('use /review')).toBe(true);
        expect(hasMessageReferenceHint('[skill:review]')).toBe(true);
        expect(hasMessageReferenceHint('see @agent')).toBe(true);
    });
});

describe('detectMessageReferences', () => {
    test('materializes canonical skill and command tags into display labels', () => {
        const spans = detectMessageReferences('[skill:review] then [command:/abs/run.md]');
        expect(spans.map((span) => [span.kind, span.label, span.raw])).toEqual([
            ['skill', '@review', '[skill:review]'],
            ['command', '/run', '[command:/abs/run.md]'],
        ]);
    });

    test('highlights installed @ skills without stealing agent mentions', () => {
        const spans = detectMessageReferences('use @review and @build', {
            skillNames: new Set(['review', 'build']),
            agentNames: new Set(['build']),
        });
        expect(spans.map((span) => [span.kind, span.label])).toEqual([
            ['skill', '@review'],
            ['agent', '@build'],
        ]);
    });

    test('highlights installed slash skills without treating unknown tokens as skills', () => {
        const spans = detectMessageReferences('run /review and /not-a-skill', {
            skillNames: new Set(['review']),
        });
        expect(spans).toEqual([
            {
                start: 4,
                end: 11,
                kind: 'skill',
                raw: '/review',
                label: '/review',
                payload: { kind: 'skill', skillName: 'review' },
            },
        ]);
    });

    test('detects reserved-slot slash chips for skills and commands after copy/paste', () => {
        const skillSpans = detectMessageReferences('run /\u2003review please', {
            skillNames: new Set(['review']),
        });
        expect(skillSpans).toEqual([
            {
                start: 4,
                end: 12,
                kind: 'skill',
                raw: '/\u2003review',
                label: '/review',
                payload: { kind: 'skill', skillName: 'review' },
            },
        ]);

        const commandSpans = detectMessageReferences('/\u2003release  包含当前所有 changes', {
            commandNames: new Set(['release']),
        });
        expect(commandSpans).toEqual([
            {
                start: 0,
                end: 9,
                kind: 'command',
                raw: '/\u2003release',
                label: '/release',
                payload: { kind: 'command', commandName: 'release' },
            },
        ]);
    });

    test('decorates image citations and skips markdown links', () => {
        const spans = detectMessageReferences('see [shot.png] and [docs](https://example.com)', {
            citationIcons: new Map([['shot.png', 'image']]),
        });
        expect(spans.map((span) => [span.kind, span.label])).toEqual([
            ['image', 'shot.png'],
        ]);
    });

    test('infers image citations from common extensions without explicit context', () => {
        const spans = detectMessageReferences('paste [desktop.webp]');
        expect(spans.map((span) => [span.kind, span.label])).toEqual([
            ['image', 'desktop.webp'],
        ]);
    });

    test('displays path-only image citations as short image labels without changing source text', () => {
        for (const path of ['/tmp/yuri-prompt-test/image-1.png', 'C:\\Temp\\yuri-prompt-test\\image-1.png', '/tmp/My Images/image-1.png']) {
            const text = `[${path}] please review`;
            const parts = buildMessageReferenceParts(text);
            expect(parts?.[0]).toMatchObject({
                type: 'reference',
                span: { raw: `[${path}]` },
                decoration: { kind: 'image', label: 'image-1.png', icon: 'file-image' },
            });
            expect(parts?.[1]).toEqual({ type: 'text', text: ' please review' });
        }
    });

    test('keeps a pasted absolute path with spaces highlighted after send', () => {
        const path = '/Users/example/Library/Application Support/com.example.clipboard/clipboard/image.png';
        const prose = ' 我们的滚动条不能在这个位置';
        const text = `@${path}${prose}`;
        const parts = buildMessageReferenceParts(text, { allowPathHeuristics: true });
        expect(parts?.map((part) => (
            part.type === 'text' ? part.text : [part.decoration.kind, part.span.raw, part.decoration.path]
        ))).toEqual([
            ['file', `@${path}`, path],
            prose,
        ]);
        expect(detectMessageReferences(`see @${path} next`, { allowPathHeuristics: true }).map((span) => span.raw)).toEqual([
            `@${path}`,
        ]);
        expect(detectMessageReferences('@/release notes', { allowPathHeuristics: true }).every((span) => !span.raw.includes(' '))).toBe(true);
        expect(detectMessageReferences('@src/a.ts please review', { allowPathHeuristics: true }).map((span) => span.raw)).toEqual([
            '@src/a.ts',
        ]);
    });

    test('highlights a confirmed file path that contains spaces', () => {
        const path = 'docs/My Notes/spec.md';
        const spans = detectMessageReferences(`see @${path} please`, {
            filePaths: new Set([path]),
        });
        expect(spans.map((span) => [span.kind, span.raw])).toEqual([
            ['file', `@${path}`],
        ]);
    });

    test('does not decorate npm scoped packages as file mentions', () => {
        const spans = detectMessageReferences('keep @tencent/agent-tracker-opencode-plugin and @src/a.ts', {
            allowPathHeuristics: true,
        });
        expect(spans.map((span) => [span.kind, span.label])).toEqual([
            ['file', '@src/a.ts'],
        ]);
    });

    test('detects session tokens and path/agent mentions', () => {
        const spans = detectMessageReferences('ask @build about @src/a.ts and @session:ses_1', {
            agentNames: new Set(['build']),
            allowPathHeuristics: true,
            sessionTitles: new Map([['ses_1', 'Prior chat']]),
        });
        expect(spans.map((span) => [span.kind, span.label])).toEqual([
            ['agent', '@build'],
            ['file', '@src/a.ts'],
            ['session', 'Prior chat'],
        ]);
    });

    test('detects exact visible session labels from semantic message context', () => {
        const spans = detectMessageReferences('@Yuri status please review', {
            sessionMentions: [{ sessionId: 'ses_1', sessionLabel: 'Yuri status' }],
        });
        expect(spans).toEqual([{
            start: 0,
            end: 12,
            kind: 'session',
            raw: '@Yuri status',
            label: 'Yuri status',
            payload: { kind: 'session', sessionId: 'ses_1', sessionLabel: 'Yuri status' },
        }]);
    });

    test('detects reserved-slot session labels from semantic message context', () => {
        const parts = buildMessageReferenceParts(`@\u2003MessageReferenceChip 间距调整`, {
            sessionMentions: [{ sessionId: 'ses_1', sessionLabel: 'MessageReferenceChip' }],
        });
        expect(parts?.map((part) => (
            part.type === 'text' ? part.text : [part.decoration.kind, part.decoration.label, part.decoration.icon]
        ))).toEqual([
            ['session', 'MessageReferenceChip', 'chat-thread'],
            ' 间距调整',
        ]);
    });

    test('prefers skill over command when a slash name exists in both sets', () => {
        const spans = detectMessageReferences('/review', {
            skillNames: new Set(['review']),
            commandNames: new Set(['review']),
        });
        expect(spans.map((span) => span.kind)).toEqual(['skill']);
    });
});

describe('tokenizeMessageReferences', () => {
    test('splits plain text around decorated spans', () => {
        const spans = detectMessageReferences('Start /review now', {
            skillNames: new Set(['review']),
        });
        const parts = tokenizeMessageReferences('Start /review now', spans);
        expect(parts.map((part) => part.type === 'text' ? part.text : [part.decoration.kind, part.decoration.label, part.decoration.icon])).toEqual([
            'Start ',
            ['skill', '/review', 'book-open'],
            ' now',
        ]);
    });

    test('buildMessageReferenceParts returns null for undecorated text', () => {
        expect(buildMessageReferenceParts('plain text only')).toBeNull();
    });

    test('buildMessageReferenceParts hides citation wrappers in decoration labels', () => {
        const parts = buildMessageReferenceParts('[image-1.png] please review', {
            citationIcons: new Map([['image-1.png', 'image']]),
        });
        expect(parts?.[0]?.type).toBe('reference');
        if (parts?.[0]?.type !== 'reference') throw new Error('expected reference part');
        expect([parts[0].decoration.kind, parts[0].decoration.label, parts[0].decoration.icon]).toEqual([
            'image',
            'image-1.png',
            'file-image',
        ]);
    });

    test('buildMessageReferenceParts shows the short image name for expanded host paths', () => {
        const path = '/data/yuri/prompt-attachments/aa/one.png';
        const parts = buildMessageReferenceParts(`[${path}] please review`, {
            citationIcons: new Map([[path.toLowerCase(), 'image']]),
            citationDisplayNames: new Map([[path.toLowerCase(), 'image-1.png']]),
        });
        expect(parts?.[0]?.type).toBe('reference');
        if (parts?.[0]?.type !== 'reference') throw new Error('expected reference part');
        expect(parts[0].decoration.label).toBe('image-1.png');
    });
});

describe('toComposerHighlightRanges', () => {
    test('projects skill and image spans into overlay-compatible ranges', () => {
        const spans = detectMessageReferences('/review [shot.png]', {
            skillNames: new Set(['review']),
            citationIcons: new Map([['shot.png', 'image']]),
        });
        expect(toComposerHighlightRanges(spans).map((range) => [
            range.style,
            range.skillName ?? range.visual?.label,
            range.visual?.icon,
        ])).toEqual([
            ['mentionCommand', 'review', 'book-open'],
            ['mentionFile', 'shot.png', 'file-image'],
        ]);
    });

    test('projects command spans with a bare label so reserved slots stay metric-safe', () => {
        const spans = detectMessageReferences('/\u2003loop', {
            commandNames: new Set(['loop']),
        });
        const ranges = toComposerHighlightRanges(spans);
        expect(ranges).toHaveLength(1);
        expect(ranges[0]?.visual).toEqual({
            trigger: '/\u2003',
            icon: 'command',
            align: 'end',
            label: 'loop',
            suffix: undefined,
            slot: 'reserved',
        });
    });
});

describe('messageReferenceTriggerIconSpec', () => {
    test('keeps all reference kinds on the shared icon contract', () => {
        expect(messageReferenceTriggerIconSpec({ kind: 'image', label: 'image-1.png', icon: 'file-image', className: 'reference' })).toEqual({
            trigger: '[', icon: 'file-image', label: 'image-1.png', suffix: ']',
        });
        expect(messageReferenceTriggerIconSpec({ kind: 'session', label: 'Yuri', icon: 'chat-thread', className: 'reference' })).toEqual({
            trigger: '@', icon: 'chat-thread', label: 'Yuri',
        });
        expect(messageReferenceTriggerIconSpec({ kind: 'agent', label: '@general', icon: 'ai-agent', className: 'reference', agentName: 'general' })).toEqual({
            trigger: '@', icon: 'ai-agent', label: 'general',
        });
        expect(messageReferenceTriggerIconSpec({ kind: 'file', label: '@src/a.ts', icon: 'file', className: 'reference', path: 'src/a.ts' })).toEqual({
            trigger: '@', icon: 'file', label: 'src/a.ts',
        });
        expect(messageReferenceTriggerIconSpec({ kind: 'file', label: '@src/', icon: 'folder', className: 'reference', path: 'src/' })).toEqual({
            trigger: '@', icon: 'folder', label: 'src/',
        });
    });

    test('decorates agent, file/directory, and skill spans with unified icons and highlight classes', () => {
        const parts = buildMessageReferenceParts('ask @general about @src/a.ts @src/ and [skill:review]', {
            agentNames: new Set(['general']),
            filePaths: new Set(['src/a.ts', 'src/']),
            allowPathHeuristics: true,
        });
        const refs = (parts ?? []).filter((part) => part.type === 'reference').map((part) => ({
            kind: part.decoration.kind,
            icon: part.decoration.icon,
            className: part.decoration.className,
        }));
        expect(refs).toEqual([
            { kind: 'agent', icon: 'ai-agent', className: 'text-[var(--primary)]' },
            { kind: 'file', icon: 'file', className: 'text-[var(--primary)]' },
            { kind: 'file', icon: 'folder', className: 'text-[var(--primary)]' },
            { kind: 'skill', icon: 'book-open', className: 'text-[var(--chat-composer-skill,var(--primary))]' },
        ]);
    });
});

describe('buildCitationHintsFromParts', () => {
    test('maps expanded host paths back to the short file-part filename', () => {
        const path = '/data/yuri/prompt-attachments/aa/one.png';
        const hints = buildCitationHintsFromParts(
            [{ type: 'file', mime: 'image/png', filename: 'image-1.png' } as Part],
            `[${path}] 这里写的什么`,
        );
        expect(hints.displayNames.get(path.toLowerCase())).toBe('image-1.png');
        expect(hints.icons.get(path.toLowerCase())).toBe('image');
    });

    test('maps ordinary file parts to attachment chips', () => {
        const hints = buildCitationHintsFromParts(
            [{ type: 'file', mime: 'application/json', filename: 'yuri-diagnostics.json' } as Part],
            '[\u2003yuri-diagnostics.json] 你看一下日志',
        );
        expect(hints.icons.get('yuri-diagnostics.json')).toBe('attachment');
    });
});
