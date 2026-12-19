import { describe, expect, it } from 'vitest';

import { sanitizeForTTS } from './summarize';

describe('sanitizeForTTS', () => {
    it('optionally retains paragraph boundaries without speaking fenced code', () => {
        const text = '**第一段。**\n\n```ts\ncode\n\nmore code\n```\n\n第二段。\n同一段。';
        expect(sanitizeForTTS(text, true)).toBe('第一段。\n\n第二段。 同一段。');
        expect(sanitizeForTTS(text)).toBe('第一段。 第二段。 同一段。');
    });
    it.each([
        '![]()',
        '![](https://example.com/image.png)',
        '![Screenshot](./image.png "Preview")',
        '![Screenshot](https://example.com/image_(1).png)',
        '![Screenshot \\] detail](./image.png)',
    ])('removes the entire image: %s', (image) => {
        expect(sanitizeForTTS(`Before${image}After`)).toBe('Before After');
        expect(sanitizeForTTS(image)).toBe('');
    });

    it('preserves speech and inline code around multiple images', () => {
        expect(sanitizeForTTS('On `main`![](a.png)and![Preview](b.png)ready!'))
            .toBe('On main and ready!');
    });

    it('strips leading YAML/TOML frontmatter before speaking', () => {
        const yaml = '\n---\ntitle: Demo\nauthor: Yee\n---\n\n正文第一段。';
        const toml = '+++\ntitle = "Demo"\n+++\n\n正文第二段。';
        expect(sanitizeForTTS(yaml)).toBe('正文第一段。');
        expect(sanitizeForTTS(toml)).toBe('正文第二段。');
    });

    it('strips markdown horizontal rules and table separator rows while preserving inline dashes', () => {
        const markdown = [
            '下面分开说清楚：',
            '',
            '---',
            '',
            '## 一、标题',
            '',
            '- - -',
            '',
            '===',
            '',
            '───',
            '',
            '| 列A | 列B |',
            '| :--- | ---: |',
            '| 值1 | 值2 |',
            '',
            '保留行内破折号——以及 --force 参数。',
        ].join('\n');
        expect(sanitizeForTTS(markdown, true)).toBe(
            '下面分开说清楚：\n\n一、标题\n\n列A 列B\n\n值1 值2\n\n保留行内破折号——以及 --force 参数。',
        );
        expect(sanitizeForTTS(markdown)).toBe(
            '下面分开说清楚： 一、标题 列A 列B 值1 值2 保留行内破折号——以及 --force 参数。',
        );
    });
});
