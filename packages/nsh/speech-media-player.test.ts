import { describe, expect, test, vi } from 'vitest';
import {
  clampSpeechRate,
  createSpeechController,
  formatMediaTime,
  formatSpeechRate,
  nextSpeechRate,
  splitSpeechMediaNodes,
  type SpeechPassage,
  type SpeechState,
} from './speech-core';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('speech media helpers', () => {
  test('splits long text into semantic nodes respecting paragraphs, punctuation, and UTF-16 surrogates', () => {
    const p1 = '第一段内容用于测试自然段落切分。'.repeat(12);
    const p2 = 'Second paragraph with emoji 😀😀😀 and clear sentences. '.repeat(8);
    const nodes = splitSpeechMediaNodes(`${p1}\n\n${p2}`);
    expect(nodes.length).toBeGreaterThanOrEqual(2);
    for (const node of nodes) {
      expect(node.length).toBeGreaterThan(0);
      expect(node.length).toBeLessThanOrEqual(360);
      // Verify no unpaired high surrogate at end of chunk.
      expect(/[\uD800-\uDBFF]$/u.test(node)).toBe(false);
    }
  });

  test('cycles and formats playback speed and media clock cleanly', () => {
    expect(nextSpeechRate(1)).toBe(1.25);
    expect(nextSpeechRate(1.25)).toBe(1.5);
    expect(nextSpeechRate(1.5)).toBe(1.75);
    expect(nextSpeechRate(1.75)).toBe(2);
    expect(nextSpeechRate(2)).toBe(0.75);
    expect(nextSpeechRate(0.75)).toBe(1);

    expect(formatSpeechRate(1)).toBe('1x');
    expect(formatSpeechRate(1.25)).toBe('1.25x');
    expect(formatSpeechRate(2)).toBe('2x');
    expect(clampSpeechRate(5)).toBe(2);
    expect(clampSpeechRate(0.1)).toBe(0.5);

    expect(formatMediaTime(0)).toBe('0:00');
    expect(formatMediaTime(65.9)).toBe('1:05');
    expect(formatMediaTime(3661)).toBe('1:01:01');
  });

  test('drops divider lines and punctuation-only paragraphs from semantic media nodes', () => {
    expect(splitSpeechMediaNodes('第一段。\n\n---\n\n（）\n\n……\n\n第二段。')).toEqual(['第一段。', '第二段。']);
    expect(splitSpeechMediaNodes('---\n\n===\n\n...')).toEqual([]);
  });
});

describe('createSpeechController media mode', () => {
  const preparedSettings = { visible: true, provider: 'volcengine', mode: 'final', rate: 1.25 };

  function setup(impl: (name: string, body: Record<string, unknown>) => Promise<unknown>) {
    let state: SpeechState = { status: 'unloaded' };
    let passage: SpeechPassage | null = null;
    const call = vi.fn(impl);
    const controller = createSpeechController({
      owner: 'global-media-test',
      mediaMode: true,
      current: () => true,
      call,
      changed: next => {
        state = next;
      },
      passage: next => {
        passage = next;
      },
    });
    return { controller, call, state: () => state, passage: () => passage };
  }

  test('dispatches speech.play with semantic nodes and supports pause, resume, ±15s seek, and live setRate without refetching', async () => {
    const activePlay = deferred<void>();
    const x = setup(async (name) => {
      if (name === 'speech.prepare') return preparedSettings;
      if (name === 'speech.play') return activePlay.promise;
      return null;
    });

    const longText = `${'第一段测试文本，用于验证流式分段播放。'.repeat(16)}\n\n${'第二段测试文本，用于验证后台预拉取和补偿。'.repeat(16)}`;
    const playPromise = x.controller.play('msg-1', longText, false, 'manual', () => true, {
      title: 'Session A',
      subtitle: 'Yuri',
    });

    await vi.waitFor(() => {
      expect(x.call).toHaveBeenCalledWith('speech.play', expect.objectContaining({ owner: 'global-media-test', messageID: 'msg-1', title: 'Session A', subtitle: 'Yuri', rate: 1.25 }));
    });
    const playCall = x.call.mock.calls.find(([n]) => n === 'speech.play')![1];
    expect(Array.isArray(playCall.nodes)).toBe(true);
    expect((playCall.nodes as string[]).length).toBeGreaterThanOrEqual(2);
    const rev = playCall.revision as number;

    // Native reports playing + progress + buffering
    x.controller.event('speech.state', {
      owner: 'global-media-test',
      revision: rev,
      status: 'playing',
      position: 20.5,
      buffered: 48.0,
      duration: null,
      rate: 1.25,
      nodeIndex: 0,
      nodeCount: (playCall.nodes as string[]).length,
      failedNodes: 0,
      retrying: false,
    });
    expect(x.state()).toMatchObject({ status: 'playing', position: 20.5, buffered: 48.0, duration: null, rate: 1.25 });

    // Pause -> Resume
    await x.controller.pause();
    expect(x.state().status).toBe('paused');
    expect(x.call).toHaveBeenCalledWith('speech.pause', { owner: 'global-media-test', revision: rev });

    await x.controller.resume();
    expect(x.state().status).toBe('playing');
    expect(x.call).toHaveBeenCalledWith('speech.resume', { owner: 'global-media-test', revision: rev });

    // Seek -15s & +15s
    await x.controller.seekBy(-15);
    expect(x.call).toHaveBeenCalledWith('speech.seek', { owner: 'global-media-test', revision: rev, delta: -15 });
    expect(x.state().position).toBeCloseTo(5.5, 2);

    await x.controller.seek(30);
    expect(x.call).toHaveBeenCalledWith('speech.seek', { owner: 'global-media-test', revision: rev, position: 30 });

    // Dynamic rate change without refetching speech.play
    await x.controller.setRate(1.75);
    expect(x.call).toHaveBeenCalledWith('speech.setRate', { owner: 'global-media-test', revision: rev, rate: 1.75 });
    expect(x.state().rate).toBe(1.75);
    expect(x.call.mock.calls.filter(([n]) => n === 'speech.play')).toHaveLength(1);

    // Node compensation / retry telemetry propagates cleanly
    x.controller.event('speech.state', {
      owner: 'global-media-test',
      revision: rev,
      status: 'buffering',
      position: 30,
      buffered: 48,
      duration: 92,
      rate: 1.75,
      nodeIndex: 1,
      nodeCount: (playCall.nodes as string[]).length,
      failedNodes: 1,
      retrying: true,
    });
    expect(x.state()).toMatchObject({ status: 'buffering', duration: 92, failedNodes: 1, retrying: true });

    activePlay.resolve();
    expect(await playPromise).toBe('completed');
    expect(x.state().status).toBe('idle');
  });

  test('allows subtitle highlight to move backward after seeking backward', async () => {
    const activePlay = deferred<void>();
    const x = setup(async (name) => {
      if (name === 'speech.prepare') return preparedSettings;
      if (name === 'speech.play') return activePlay.promise;
      return null;
    });

    const text = '第一句内容。第二句内容。';
    const playPromise = x.controller.play('msg-2', text);
    await vi.waitFor(() => expect(x.call).toHaveBeenCalledWith('speech.play', expect.anything()));
    const rev = x.call.mock.calls.find(([n]) => n === 'speech.play')![1].revision as number;

    x.controller.event('speech.subtitle', {
      owner: 'global-media-test',
      revision: rev,
      subtitles: [
        { text: '第一句内容。', words: [{ word: '第一句内容。', startTime: 0, endTime: 2 }] },
        { text: '第二句内容。', words: [{ word: '第二句内容。', startTime: 2, endTime: 4 }] },
      ],
    });
    x.controller.event('speech.state', { owner: 'global-media-test', revision: rev, status: 'playing', position: 3.0, buffered: 4, duration: 4, rate: 1 });
    const laterStart = x.passage()?.start ?? -1;
    expect(laterStart).toBeGreaterThan(0);

    await x.controller.seek(0.5);
    x.controller.event('speech.state', { owner: 'global-media-test', revision: rev, status: 'playing', position: 0.5, buffered: 4, duration: 4, rate: 1 });
    expect(x.passage()?.start).toBe(0);

    activePlay.resolve();
    await playPromise;
  });

  test('strips markdown horizontal rules before dispatching speech.play and preserves subtitle alignment across dividers', async () => {
    const activePlay = deferred<void>();
    const x = setup(async (name) => {
      if (name === 'speech.prepare') return preparedSettings;
      if (name === 'speech.play') return activePlay.promise;
      return null;
    });

    const markdown = '分开说清楚：\n\n---\n\n## 一、委派出去的 Remote Subagent';
    const playPromise = x.controller.play('msg-divider', markdown);
    await vi.waitFor(() => expect(x.call).toHaveBeenCalledWith('speech.play', expect.anything()));
    const playCall = x.call.mock.calls.find(([n]) => n === 'speech.play')![1];
    expect(playCall.nodes).toEqual(['分开说清楚：', '一、委派出去的 Remote Subagent']);
    const rev = playCall.revision as number;

    x.controller.event('speech.subtitle', {
      owner: 'global-media-test',
      revision: rev,
      subtitles: [
        { text: '分开说清楚：', words: [{ word: '分开说清楚', startTime: 0, endTime: 1.5 }] },
        { text: '一、委派出去的 Remote Subagent', words: [{ word: '一', startTime: 1.5, endTime: 3.5 }] },
      ],
    });
    x.controller.event('speech.state', { owner: 'global-media-test', revision: rev, status: 'playing', position: 2.0, buffered: 3.5, duration: 3.5, rate: 1 });
    expect(x.passage()).toEqual({ source: markdown, start: 5, end: 25 });

    activePlay.resolve();
    await playPromise;
  });

  test('persistent global player contract keeps speaker action from dismissing player and preserves live stream across page re-prepares', () => {
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    const dir = path.dirname(new URL(import.meta.url).pathname);

    const speechTsx = fs.readFileSync(path.join(dir, 'speech.tsx'), 'utf8');
    expect(speechTsx).toContain('if (c.persistInPlayer)');
    expect(speechTsx).toContain("if (status() === 'paused') await c.resume?.();");

    const globalSpeech = fs.readFileSync(path.join(dir, 'global-speech.ts'), 'utf8');
    expect(globalSpeech).toContain('yuri.tts.globalPlayer.v1');
    expect(globalSpeech).toContain('explicitCloseRequested');
    expect(globalSpeech).toContain('refreshSurfaceBinding');
    expect(globalSpeech).toContain('boundScope.hostID === scope.hostID');

    const resourcesTsx = fs.readFileSync(path.join(dir, 'resources.tsx'), 'utf8');
    expect(resourcesTsx).toContain('bindGlobalSpeechSurface');
    expect(resourcesTsx).not.toContain("speech.stop('lifecycle')");

    const iosBridge = fs.readFileSync(path.join(dir, 'ios/SpeechPlaybackBridge.swift'), 'utf8');
    expect(iosBridge).toContain('let keepLiveMedia = self.owner == owner');
    expect(iosBridge).toContain('if !keepLiveMedia { self.invalidate() }');

    const androidBridge = fs.readFileSync(path.join(dir, 'android/src/com/yee94/yuri/nsh/SpeechPlaybackBridge.java'), 'utf8');
    expect(androidBridge).toContain('keepLiveMedia = ownerValue.equals(this.owner) && activeSession != null');
    expect(androidBridge).toContain('if (!keepLiveMedia) forceInvalidate();');
  });

  test('integrates follow/anchor control with green active fill inside the global player console', () => {
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    const dir = path.dirname(new URL(import.meta.url).pathname);

    const playerTsx = fs.readFileSync(path.join(dir, 'tts-media-player.tsx'), 'utf8');
    expect(playerTsx).toContain('testID="tts-player-follow"');
    expect(playerTsx).toContain("token('voice-active-fill')");
    expect(playerTsx).toContain('global.toggleFollow()');
    expect(playerTsx).toContain('<MenuButton');
    expect(playerTsx).toContain('testID="tts-player-rate"');

    const globalSpeech = fs.readFileSync(path.join(dir, 'global-speech.ts'), 'utf8');
    expect(globalSpeech).toContain('toggleFollow()');
    expect(globalSpeech).toContain('registerFollowResume(');

    for (const file of ['chat-voice-controller.ts', 'desktop-chat.tsx', 'resources.tsx', 'desktop-workbench.tsx']) {
      expect(fs.readFileSync(path.join(dir, file), 'utf8')).toContain('registerFollowResume(');
    }
    for (const file of ['chat-page.tsx', 'desktop-chat.tsx', 'resources.tsx']) {
      expect(fs.readFileSync(path.join(dir, file), 'utf8')).not.toContain('NativeSpeechFollowButton');
    }
  });
});
