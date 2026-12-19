import { describe, expect, it } from 'vitest';
import { downloadChannelImage, findMarkdownImages, stripMarkdownImages } from './channel-media.ts';

describe('channel media', () => {
  it('finds and strips Markdown image embeds while preserving surrounding text', () => {
    const value = '前文\n\n![配图](https://example.com/images/report.png)\n\n后文';
    const images = findMarkdownImages(value);
    expect(images).toHaveLength(1);
    expect(images[0]!.url).toBe('https://example.com/images/report.png');
    expect(stripMarkdownImages(value, images)).toBe('前文\n\n后文');
  });

  it('downloads a bounded HTTPS image and derives a safe filename', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const image = await downloadChannelImage(
      'https://example.com/assets/report.png!preview.webp',
      (async () => new Response(bytes, { headers: { 'Content-Type': 'image/png' } })) as typeof fetch,
    );
    expect(image).toEqual({ bytes, mimeType: 'image/png', filename: 'report.png_preview.webp' });
  });

  it('rejects insecure image URLs before making a request', async () => {
    await expect(downloadChannelImage('http://example.com/image.png', (async () => {
      throw new Error('fetch should not run');
    }) as typeof fetch)).rejects.toThrow('channel_image_url_rejected');
  });
});
