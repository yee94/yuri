import { describe, expect, it, vi } from 'vitest';
import {
  createSaveAbortController,
  directMediaResourceSource,
  MEDIA_SAVE_RING_CIRCUMFERENCE,
  mediaSaveProgressRingSvgDataUri,
  parseResourceProgressEvent,
  runNativeMediaSave,
} from './native-media-save-core';
import type { RuntimeScope } from './runtime-scope';

const scope: RuntimeScope = {
  hostID: 'host-1',
  lease: '00000000-0000-4000-8000-000000000001',
};

describe('mediaSaveProgressRingSvgDataUri', () => {
  it('renders track + proportional clockwise arc for determinate percentages and 25% arc for indeterminate', () => {
    const decode = (uri: string) => decodeURIComponent(uri.replace(/^data:image\/svg\+xml,/, ''));

    const zero = decode(mediaSaveProgressRingSvgDataUri(0));
    expect(zero).toContain('opacity="0.25"');
    expect(zero).not.toContain('stroke-dasharray=');

    const half = decode(mediaSaveProgressRingSvgDataUri(50));
    expect(half).toContain(`stroke-dasharray="${(MEDIA_SAVE_RING_CIRCUMFERENCE * 0.5).toFixed(3)} ${MEDIA_SAVE_RING_CIRCUMFERENCE.toFixed(3)}"`);

    const full = decode(mediaSaveProgressRingSvgDataUri(140));
    expect(full).toContain(`stroke-dasharray="${MEDIA_SAVE_RING_CIRCUMFERENCE.toFixed(3)} ${MEDIA_SAVE_RING_CIRCUMFERENCE.toFixed(3)}"`);

    const indeterminate = decode(mediaSaveProgressRingSvgDataUri(null));
    expect(indeterminate).toContain(`stroke-dasharray="${(MEDIA_SAVE_RING_CIRCUMFERENCE * 0.25).toFixed(3)} ${MEDIA_SAVE_RING_CIRCUMFERENCE.toFixed(3)}"`);
  });
});

describe('parseResourceProgressEvent', () => {
  it('parses explicit percent or received/total and ignores unrelated payloads', () => {
    expect(parseResourceProgressEvent(null)).toBeNull();
    expect(parseResourceProgressEvent({ percent: 50 })).toBeNull();
    expect(parseResourceProgressEvent({ lease: 'l1', received: 50, total: 200 })).toEqual({
      requestId: undefined,
      lease: 'l1',
      phase: undefined,
      received: 50,
      total: 200,
      percent: 25,
    });
    expect(parseResourceProgressEvent({ requestId: 'r1', phase: 'download', percent: 87.6 })).toEqual({
      requestId: 'r1',
      lease: undefined,
      phase: 'download',
      received: undefined,
      total: null,
      percent: 88,
    });
  });
});

describe('directMediaResourceSource', () => {
  it('normalizes public image/video/audio URLs and data URLs while rejecting credentialed URLs', () => {
    expect(directMediaResourceSource('https://cdn.example/shot.png', 'Screenshot')).toEqual({
      kind: 'publicMedia',
      name: 'Screenshot.png',
      mime: '',
      url: 'https://cdn.example/shot.png',
    });
    expect(directMediaResourceSource('https://cdn.example/track.mp3', undefined, 'audio')).toEqual({
      kind: 'publicMedia',
      name: 'track.mp3',
      mime: '',
      url: 'https://cdn.example/track.mp3',
    });
    expect(directMediaResourceSource('data:image/png;base64,aW1hZ2U=', 'pic')).toEqual({
      kind: 'inlineMedia',
      name: 'pic.png',
      mime: 'image/png',
      data: 'aW1hZ2U=',
    });
    expect(directMediaResourceSource('https://user:pass@cdn.example/a.png')).toBeNull();
    expect(directMediaResourceSource('https://cdn.example/a.png?yuri_url_token=secret')).toBeNull();
  });
});

describe('runNativeMediaSave', () => {
  it('reuses a held lease without reading or releasing it, streaming throttled progress to saved', async () => {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const onEvent = (event: string, listener: (payload: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
      return () => { listeners.get(event)?.delete(listener); };
    };
    const emit = (event: string, payload: unknown) => {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    };

    const call = vi.fn(async (name: string) => {
      if (name === 'resources.present') {
        emit('resources.progress', { lease: 'other-lease', percent: 99 });
        emit('resources.progress', { lease: 'held-1', received: 25, total: 100 });
        emit('resources.progress', { lease: 'held-1', received: 25, total: 100 });
        emit('resources.progress', { lease: 'held-1', received: 80, total: 100 });
        return { completed: true };
      }
      throw new Error(`Unexpected call: ${name}`);
    });

    const controller = createSaveAbortController();
    const progress: Array<number | null> = [];
    const result = await runNativeMediaSave({
      call,
      onEvent,
      generateId: () => 'req-1',
      scope,
      lease: 'held-1',
      kind: 'audio',
      context: {
        signal: controller.signal,
        onProgress: p => progress.push(p),
      },
    });

    expect(result).toBe('saved');
    expect(progress).toEqual([null, 25, 80, 100]);
    expect(call.mock.calls.map(([name]) => name)).toEqual(['resources.present']);
    expect(listeners.get('resources.progress')?.size ?? 0).toBe(0);
  });

  it('reads a temporary lease for file sources, returns cancelled when picker cancels, and always releases the temporary lease', async () => {
    const call = vi.fn(async (name: string) => {
      if (name === 'resources.read') return { kind: 'audio', lease: 'temp-lease', size: 1024 };
      if (name === 'resources.present') return { completed: false };
      if (name === 'resources.close' || name === 'resources.release') return true;
      throw new Error(`Unexpected call: ${name}`);
    });

    const controller = createSaveAbortController();
    const result = await runNativeMediaSave({
      call,
      generateId: () => 'req-audio',
      scope,
      source: { kind: 'file', path: '/workspace/song.mp3' },
      kind: 'audio',
      context: { signal: controller.signal, onProgress: () => {} },
    });

    expect(result).toBe('cancelled');
    expect(call).toHaveBeenCalledWith('resources.read', { path: '/workspace/song.mp3', requestId: 'req-audio', expectedHost: scope }, { timeout: 0 });
    expect(call).toHaveBeenCalledWith('resources.present', { lease: 'temp-lease', action: 'save' }, { timeout: 0 });
    expect(call).toHaveBeenCalledWith('resources.close', { lease: 'temp-lease' });
    expect(call).toHaveBeenCalledWith('resources.release', { lease: 'temp-lease' });
  });

  it('cancels an in-flight read when aborted on slide switch or close', async () => {
    let rejectRead!: (err: Error) => void;
    const call = vi.fn((name: string) => {
      if (name === 'resources.read') {
        return new Promise((_resolve, reject) => { rejectRead = reject; });
      }
      return Promise.resolve(true);
    });

    const controller = createSaveAbortController();
    const promise = runNativeMediaSave({
      call,
      generateId: () => 'req-abort',
      scope,
      source: { kind: 'file', path: '/workspace/pic.png' },
      kind: 'image',
      context: { signal: controller.signal, onProgress: () => {} },
    });

    controller.abort();
    rejectRead(new Error('cancelled'));
    await expect(promise).resolves.toBe('cancelled');
    expect(call).toHaveBeenCalledWith('resources.cancel', { requestId: 'req-abort' });
  });

  it('falls back to opening external URL on older native shells that reject direct public image reads', async () => {
    const call = vi.fn(async (name: string) => {
      if (name === 'resources.read') throw new Error('invalid_source');
      return true;
    });
    const openExternalUrl = vi.fn(async () => true);
    const controller = createSaveAbortController();

    const result = await runNativeMediaSave({
      call,
      generateId: () => 'req-fallback',
      scope,
      directSrc: 'https://cdn.example/photo.png',
      kind: 'image',
      openExternalUrl,
      context: { signal: controller.signal, onProgress: () => {} },
    });

    expect(result).toBe('cancelled');
    expect(openExternalUrl).toHaveBeenCalledWith('https://cdn.example/photo.png');
  });
});
