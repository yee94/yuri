import { describe, expect, it } from 'vitest';
import type { ChatTarget, Message } from './model';
import {
  collectSessionMediaEntries,
  extractMarkdownMediaFromText,
  findSessionMediaIndex,
  mergeSessionGallerySlots,
  sessionAttachmentMediaKey,
  sessionGalleryOrder,
  type MountedGalleryLike,
} from './native-media-gallery-core';
import type { NativeBodyRow } from './transcript-body-model';

const target: ChatTarget = {
  kind: 'session',
  id: 'ses_gallery_1',
  title: 'Gallery Test',
  directory: '/workspace/repo',
};

function makeMessage(id: string, role: 'user' | 'assistant', parts: Array<Record<string, unknown>>): Message {
  return {
    id,
    role,
    text: '',
    reasoning: '',
    tools: [],
    cards: [],
    files: [],
    content: parts,
  } as unknown as Message;
}

function makeRow(messages: Message[], isLastTurn = false): NativeBodyRow {
  return {
    key: messages[0]!.id,
    head: messages[0]!,
    tail: messages[messages.length - 1]!,
    messages,
    isLastTurn,
  };
}

describe('extractMarkdownMediaFromText', () => {
  it('extracts images, video links, and audio links in order while ignoring code fences and non-media links', () => {
    const md = [
      'Here is a screenshot ![First](https://cdn.example/one.png "tip") and a doc [README](./README.md).',
      '```markdown',
      '![IgnoredInFence](https://cdn.example/ignored.png)',
      '[IgnoredVideo](https://cdn.example/ignored.mp4)',
      '[IgnoredAudio](https://cdn.example/ignored.mp3)',
      '```',
      'Inline `![IgnoredInline](https://cdn.example/inline.png)` should not count.',
      'And a demo [Screen Recording](https://cdn.example/demo.mp4?v=2), [Voice Note](https://cdn.example/voice.mp3), followed by ![Second](/workspace/repo/two.jpg).',
    ].join('\n');

    expect(extractMarkdownMediaFromText(md)).toEqual([
      { kind: 'image', url: 'https://cdn.example/one.png', alt: 'First' },
      { kind: 'video', url: 'https://cdn.example/demo.mp4?v=2', alt: 'Screen Recording' },
      { kind: 'audio', url: 'https://cdn.example/voice.mp3', alt: 'Voice Note' },
      { kind: 'image', url: '/workspace/repo/two.jpg', alt: 'Second' },
    ]);
  });
});

describe('collectSessionMediaEntries', () => {
  it('keeps path-only Read images on their remote machine in the gallery', () => {
    const remote = { hubId: 'hub', hostId: 'remote', instanceId: 'peer', scopeGeneration: 'first' };
    const reply = makeMessage('message', 'assistant', [{ id: 'read', type: 'tool', name: 'read',
      state: { status: 'completed', input: { filePath: '../screens/result.jpg' } } }]);
    const items = collectSessionMediaEntries([makeRow([reply])], { ...target, remote }, 'hub');
    expect(items.map(item => item.source)).toMatchObject([
      { kind: 'remoteMedia', path: '/workspace/screens/result.jpg', directory: '/workspace/screens', target: remote },
    ]);
  });

  it('indexes HTML and Markdown images in reply order on the same peer, excluding literal code', () => {
    const remote = { hubId: 'hub', hostId: 'remote', instanceId: 'peer', scopeGeneration: 'first' };
    const reply = makeMessage('message', 'assistant', [{ id: 'part', type: 'text', text: [
      '## 实际运行效果', '', '<img src="../counter-vip/verification/vip-avatars-entry.jpg" width="360" />',
      '', '![avatars](avatars.jpg)', '', "<IMG alt='Second' src='second.jpg'>",
      '`<img src="inline.png">`', '```html', '<img src="example.png">', '```',
      '<img data-src="wrong.png">', '<img src="https://other.example/private.png">',
    ].join('\n') }]);
    const items = collectSessionMediaEntries([makeRow([reply])], { ...target, remote }, 'hub', 'https://host.example');
    expect(items.map(item => item.source)).toMatchObject([
      { kind: 'remoteMedia', path: '/workspace/counter-vip/verification/vip-avatars-entry.jpg', target: remote },
      { kind: 'remoteMedia', path: '/workspace/repo/avatars.jpg', target: remote },
      { kind: 'remoteMedia', path: '/workspace/repo/second.jpg', target: remote },
    ]);
    expect(items[2]?.label).toBe('Second');
  });

  it('keeps the original remote authority for both images in a Markdown table', () => {
    const remote = { hubId: 'hub', hostId: 'remote', instanceId: 'peer', scopeGeneration: 'first' };
    const reply = makeMessage('message', 'assistant', [{ id: 'part', type: 'text',
      text: '| A | B |\n|---|---|\n| ![First](../sibling/verification/a.jpg) | ![Second](../sibling/verification/b.jpg) |' }]);
    const items = collectSessionMediaEntries([makeRow([reply])], { ...target, remote }, 'hub', 'https://host.example');
    expect(items.map(i => i.source)).toEqual(['a.jpg', 'b.jpg'].map(name => ({
      kind: 'remoteMedia', name, directory: '/workspace/sibling/verification', path: `/workspace/sibling/verification/${name}`, target: remote,
    })));
  });

  it('collects images, videos, and audio across multiple messages in chronological order', () => {
    const fileImg1 = { id: 'p_img1', type: 'file', filename: 'a.png', mime: 'image/png', url: '/workspace/repo/a.png' };
    const fileVid1 = { id: 'p_vid1', type: 'file', filename: 'clip.mp4', mime: 'video/mp4', url: 'https://cdn.example/clip.mp4' };
    const fileAud1 = { id: 'p_aud1', type: 'file', filename: 'song.mp3', mime: 'audio/mpeg', url: '/workspace/repo/song.mp3' };
    const fileDoc = { id: 'p_txt1', type: 'file', filename: 'notes.txt', mime: 'text/plain', url: '/workspace/repo/notes.txt' };

    const m1 = makeMessage('m1', 'user', [fileImg1, fileDoc, fileVid1, fileAud1]);
    const m2 = makeMessage('m2', 'assistant', [
      {
        id: 'p_text2',
        type: 'text',
        text: 'Rendered ![Chart](https://cdn.example/chart.png) and [Walkthrough](/workspace/repo/walk.mov) and [Podcast](https://cdn.example/pod.mp3).',
      },
      {
        id: 'p_read2',
        type: 'tool',
        name: 'read',
        state: { status: 'completed', input: { filePath: '/workspace/repo/snap.webp' } },
      },
    ]);

    const entries = collectSessionMediaEntries([makeRow([m1]), makeRow([m2], true)], target, 'host-1', 'https://host.example');

    expect(entries.map(e => ({ kind: e.kind, label: e.label, messageID: e.messageID }))).toEqual([
      { kind: 'image', label: 'a.png', messageID: 'm1' },
      { kind: 'video', label: 'clip.mp4', messageID: 'm1' },
      { kind: 'audio', label: 'song.mp3', messageID: 'm1' },
      { kind: 'image', label: 'Chart', messageID: 'm2' },
      { kind: 'video', label: 'Walkthrough', messageID: 'm2' },
      { kind: 'audio', label: 'Podcast', messageID: 'm2' },
      { kind: 'image', label: 'snap.webp', messageID: 'm2' },
    ]);

    // Strictly increasing chronological order across messages.
    for (let i = 1; i < entries.length; i += 1) {
      expect(entries[i]!.order).toBeGreaterThan(entries[i - 1]!.order);
    }

    // Direct URLs are populated for direct/public media while host files stay lease-backed.
    expect(entries[0]!.directSrc).toBeUndefined();
    expect(entries[1]!.directSrc).toBe('https://cdn.example/clip.mp4');
    expect(entries[2]!.directSrc).toBeUndefined();
    expect(entries[3]!.directSrc).toBe('https://cdn.example/chart.png');
    expect(entries[4]!.source).toEqual({ kind: 'file', path: '/workspace/repo/walk.mov' });
    expect(entries[5]!.directSrc).toBe('https://cdn.example/pod.mp3');
    expect(entries[6]!.filePath).toBe('/workspace/repo/snap.webp');

    // Lookup works by key, file reference, file path, and raw URL.
    expect(findSessionMediaIndex(entries, { key: sessionAttachmentMediaKey('m1:p_img1') })).toBe(0);
    expect(findSessionMediaIndex(entries, { file: fileVid1 })).toBe(1);
    expect(findSessionMediaIndex(entries, { file: fileAud1 })).toBe(2);
    expect(findSessionMediaIndex(entries, { rawUrl: 'https://cdn.example/chart.png' })).toBe(3);
    expect(findSessionMediaIndex(entries, { filePath: '/workspace/repo/walk.mov' })).toBe(4);
    expect(findSessionMediaIndex(entries, { rawUrl: 'https://cdn.example/pod.mp3' })).toBe(5);
    expect(findSessionMediaIndex(entries, { filePath: '/workspace/repo/snap.webp' })).toBe(6);
  });
});

describe('mergeSessionGallerySlots', () => {
  it('merges live mounted cards with off-screen catalog items and mounted-only cards in chronological order', () => {
    const m1 = makeMessage('m1', 'user', [
      { id: 'p1', type: 'file', filename: 'first.png', mime: 'image/png', url: '/workspace/repo/first.png' },
    ]);
    const m2 = makeMessage('m2', 'assistant', [
      { id: 'p2', type: 'file', filename: 'second.mp4', mime: 'video/mp4', url: 'https://cdn.example/second.mp4' },
    ]);
    const m3 = makeMessage('m3', 'user', [
      { id: 'p3', type: 'file', filename: 'third.png', mime: 'image/png', url: '/workspace/repo/third.png' },
    ]);
    const catalog = collectSessionMediaEntries([makeRow([m1]), makeRow([m2]), makeRow([m3], true)], target, 'host-1');

    // Only row 2 (third.png) and an extra Mermaid diagram in row 1 are currently mounted.
    const mountedThird: MountedGalleryLike = {
      key: sessionAttachmentMediaKey('m3:p3'),
      order: sessionGalleryOrder(2, 0, 0, 0),
      eligible: () => true,
    };
    const mountedMermaid: MountedGalleryLike = {
      key: 'mermaid:m2:0',
      order: sessionGalleryOrder(1, 0, 1, 0),
      eligible: () => true,
    };
    const mountedIneligible: MountedGalleryLike = {
      key: sessionAttachmentMediaKey('m1:p1'),
      order: sessionGalleryOrder(0, 0, 0, 0),
      eligible: () => false,
    };

    const merged = mergeSessionGallerySlots(catalog, [mountedThird, mountedMermaid, mountedIneligible]);
    expect(merged.map(s => ({ kind: s.kind, key: s.key }))).toEqual([
      { kind: 'catalog', key: sessionAttachmentMediaKey('m1:p1') },
      { kind: 'catalog', key: sessionAttachmentMediaKey('m2:p2') },
      { kind: 'mounted', key: 'mermaid:m2:0' },
      { kind: 'mounted', key: sessionAttachmentMediaKey('m3:p3') },
    ]);
  });
});
