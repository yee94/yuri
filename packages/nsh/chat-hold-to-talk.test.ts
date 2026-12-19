import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createChatHoldToTalk, tailHoldTranscript } from './chat-hold-to-talk';

vi.mock('nsh', () => ({ signal: <T>(initial: T) => {
  let value = initial;
  return Object.assign(() => value, { set: (next: T) => { value = next; } });
} }));

const point = (x = 200, y = 800, identifier = 1) => ({ pageX: x, pageY: y, identifier });
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};
function setup() {
  const result = deferred<{ text: string }>();
  const ready = deferred<void>();
  const session = { provider: 'local' as const, finish: vi.fn(() => result.promise), cancel: vi.fn(async () => {}) };
  const start = vi.fn(async (capture: Parameters<Parameters<typeof createChatHoldToTalk>[0]['start']>[0]) => {
    capture.onCancel(session.cancel);
    await ready.promise;
    return session;
  });
  const input = { start, canStart: vi.fn(() => true), active: vi.fn(), haptic: vi.fn(), focus: vi.fn(), complete: vi.fn(), failed: vi.fn(), partial: vi.fn() };
  const owner = createChatHoldToTalk(input);
  return { owner, ready, result, session, ...input };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('focuses on short tap and starts only after an eligible stationary hold', async () => {
  const h = setup();
  h.owner.down(point());
  await vi.advanceTimersByTimeAsync(299);
  h.owner.up(point());
  expect(h.focus).toHaveBeenCalledOnce();
  h.owner.down(point()); h.owner.move(point(213));
  await vi.advanceTimersByTimeAsync(400);
  h.owner.up(point(213));
  expect(h.start).not.toHaveBeenCalled();
  expect(h.focus).toHaveBeenCalledOnce();
  h.canStart.mockReturnValue(false);
  h.owner.down(point());
  await vi.advanceTimersByTimeAsync(400);
  expect(h.start).not.toHaveBeenCalled();
});

it('switches intent once per boundary and sends only the final text after returning to center', async () => {
  const h = setup();
  h.ready.resolve(); h.owner.down(point());
  await vi.advanceTimersByTimeAsync(300);
  expect(h.owner.phase()).toBe('recording');
  const capture = h.start.mock.calls[0][0];
  capture.partial('先总结'); capture.level(.4);
  expect([h.owner.caption(), h.owner.level()]).toEqual(['先总结', .4]);
  h.owner.setTargets({ top: 600, bottom: 720, middle: 200 });
  h.owner.move(point(100, 650, 2));
  h.owner.move(point(180, 650));
  for (let index = 0; index < 50; index++) h.owner.move(point(179, 650));
  h.owner.move(point(230, 650)); h.owner.move(point());
  expect(h.haptic.mock.calls).toEqual([['medium'], ['medium'], ['light']]);
  h.owner.up(point());
  expect(h.owner.phase()).toBe('processing');
  expect(h.complete).not.toHaveBeenCalled();
  h.result.resolve({ text: '先总结今天的改动。' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.complete).toHaveBeenCalledExactlyOnceWith('send', '先总结今天的改动。');
  expect(h.session.cancel).toHaveBeenCalledOnce();
  expect(h.owner.phase()).toBe('idle');
});

it('remembers edit release while setup is pending and never sends it', async () => {
  const h = setup(); h.owner.down(point());
  await vi.advanceTimersByTimeAsync(300);
  h.owner.move(point(280)); h.owner.up(point(280));
  expect(h.owner.phase()).toBe('processing');
  expect(h.session.finish).not.toHaveBeenCalled();
  h.ready.resolve(); h.result.resolve({ text: '可编辑' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.complete).toHaveBeenCalledExactlyOnceWith('edit', '可编辑');
});

it('keeps inline partials and levels separate from the full result and finishes only once', async () => {
  const h = setup();
  expect(h.owner.startInline()).toBe(true);
  expect(h.owner.startInline()).toBe(false);
  const capture = h.start.mock.calls[0][0];
  capture.partial('流式预览'); capture.level(.5);
  expect([h.owner.caption(), h.owner.level()]).toEqual(['流式预览', .5]);
  h.owner.finishInline('send');
  h.owner.finishInline('edit');
  capture.partial('迟到的预览');
  expect(h.owner.caption()).toBe('流式预览');
  expect(h.partial.mock.calls).toEqual([['流式预览']]);
  expect(h.complete).not.toHaveBeenCalled();
  h.ready.resolve(); h.result.resolve({ text: '需要完整发送的识别结果。' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.session.finish).toHaveBeenCalledOnce();
  expect(h.complete).toHaveBeenCalledExactlyOnceWith('send', '需要完整发送的识别结果。');
});

it('keeps the furthest recognized text as an editable draft when recognition finally fails', async () => {
  const h = setup();
  h.session.finish.mockImplementation(() => Promise.reject(new Error('upstream final failed')));
  h.ready.resolve(); h.owner.down(point());
  await vi.advanceTimersByTimeAsync(300);
  const capture = h.start.mock.calls[0][0];
  capture.partial('今天先把语音重试做完，然后');
  h.owner.up(point());
  // Retries re-recognize the same audio from the start and must not shrink the kept text.
  capture.partial('今天先把');
  capture.partial('今天先把语音重试做完，然后补测试');
  await vi.advanceTimersByTimeAsync(0);
  expect(h.complete).toHaveBeenCalledExactlyOnceWith('edit', '今天先把语音重试做完，然后补测试');
  expect(h.failed).toHaveBeenCalledOnce();
  expect(h.complete.mock.invocationCallOrder[0]).toBeLessThan(h.failed.mock.invocationCallOrder[0]);
  expect(h.session.cancel).toHaveBeenCalledOnce();
  expect(h.owner.phase()).toBe('idle');
});

it('keeps recognized text when the native capture is invalidated mid-recording, and reports only failure without text', async () => {
  const h = setup();
  h.ready.resolve(); expect(h.owner.startInline()).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  const capture = h.start.mock.calls[0][0];
  capture.partial('说到一半被打断');
  capture.invalidated();
  expect(h.complete).toHaveBeenCalledExactlyOnceWith('edit', '说到一半被打断');
  expect(h.failed).toHaveBeenCalledOnce();

  const empty = setup();
  empty.ready.resolve(); empty.owner.startInline();
  await vi.advanceTimersByTimeAsync(0);
  empty.start.mock.calls[0][0].invalidated();
  expect(empty.complete).not.toHaveBeenCalled();
  expect(empty.failed).toHaveBeenCalledOnce();
});

it.each(['left', 'interrupt', 'retire'] as const)('%s discards capture and ignores late recognition', async reason => {
  const h = setup(); h.owner.down(point());
  await vi.advanceTimersByTimeAsync(300);
  if (reason === 'left') { h.owner.move(point(100)); h.owner.up(point(100)); }
  if (reason === 'interrupt') h.owner.interrupt(point());
  if (reason === 'retire') { h.ready.resolve(); await vi.advanceTimersByTimeAsync(0); h.owner.up(point()); h.owner.cancel(); }
  h.ready.resolve(); h.result.resolve({ text: '不能发送' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.owner.phase()).toBe('idle');
  expect(h.session.cancel).toHaveBeenCalledOnce();
  expect(h.complete).not.toHaveBeenCalled();
});

it('keeps trailing speech visible and elides leading content when transcript overflows', () => {
  expect(tailHoldTranscript('先总结今天的改动', 40)).toBe('先总结今天的改动');
  const long = '这是最早说的一段背景铺垫内容，用来测试超长语音输入时前面的旧字是否会被自动省略掉，同时确保我刚刚说完的最后这句核心结论完整展示出来。';
  const trimmed = tailHoldTranscript(long, 32);
  expect(trimmed.startsWith('…')).toBe(true);
  expect(trimmed.endsWith('最后这句核心结论完整展示出来。')).toBe(true);
  expect(trimmed.length).toBeLessThanOrEqual(33);
});
