import { expect, test, vi } from 'vitest';
import { createSpeechController, speechSettings, type SpeechState } from './speech-core';

const settings = { visible: true, provider: 'openai-compatible', mode: 'sanitized' };
function deferred() {
  let resolve!: (value?: unknown) => void, reject!: (error: Error) => void;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function setup(work?: (name: string, value: Record<string, unknown>) => Promise<unknown>) {
  let state: SpeechState = { status: 'unloaded' }, valid = true;
  const passage = vi.fn();
  const playbackFailed = vi.fn();
  const call = vi.fn(async (name: string, value: Record<string, unknown>) => work ? work(name, value) : name === 'speech.prepare' ? settings : undefined);
  const controller = createSpeechController({ owner: 'neutral-owner', current: () => valid, call, changed: value => { state = value; }, passage, playbackFailed });
  return { controller, call, passage, playbackFailed, state: () => state, invalidate: () => { valid = false; } };
}

test('tracking follows the native start of each current segment and clears on stop', async () => {
  const first = deferred(), second = deferred();
  const x = setup(async (name, value) => name === 'speech.prepare' ? settings : name === 'speech.segment' ? (value.text === 'One.' ? first.promise : second.promise) : undefined);
  const source = 'One.\n\n**Two.**';
  const playback = x.controller.play('reply', source);
  const segments = () => x.call.mock.calls.filter(([name]) => name === 'speech.segment').map(([, value]) => value);
  await vi.waitFor(() => expect(segments()).toHaveLength(1));
  expect(x.passage.mock.calls.every(([value]) => value === null)).toBe(true);
  x.controller.event('speech.playing', segments()[0]);
  expect(x.passage).toHaveBeenLastCalledWith({ source, start: 0, end: 3 });
  first.resolve();
  await vi.waitFor(() => expect(segments()).toHaveLength(2));
  expect(x.passage).toHaveBeenLastCalledWith(null);
  x.controller.event('speech.playing', segments()[0]);
  expect(x.passage).toHaveBeenLastCalledWith(null);
  x.controller.event('speech.playing', segments()[1]);
  expect(x.passage).toHaveBeenLastCalledWith({ source, start: 3, end: 6 });
  await x.controller.stop();
  x.controller.event('speech.playing', segments()[1]);
  expect(x.passage).toHaveBeenLastCalledWith(null);
  second.resolve();
  expect(await playback).toBe('cancelled');
});
test('one settings read per page; unknown provider and failures do not become defaults', async () => {
  const x = setup();
  await Promise.all([x.controller.prepare(), x.controller.prepare()]);
  await x.controller.play('one', 'A neutral response.');
  await x.controller.play('two', 'Another neutral response.');
  expect(x.call.mock.calls.filter(([name]) => name === 'speech.prepare')).toHaveLength(1);
  expect(() => speechSettings({ ...settings, provider: 'invented' })).toThrow();
  const bad = setup(async () => { throw new Error('Fixture failure'); });
  await bad.controller.prepare();
  expect(bad.state()).toEqual({ status: 'error', failed: true });
});
test('a prepare another owner took over, a retired lease or the background ended is marked cancelled, not an actionable failure', async () => {
  const lost = setup(async name => { if (name === 'speech.prepare') throw new Error('cancelled'); });
  await lost.controller.prepare();
  expect(lost.state()).toEqual({ status: 'error', failed: true, cancelled: true });
  const unavailable = setup(async name => { if (name === 'speech.prepare') throw new Error('speech_unavailable'); });
  await unavailable.controller.prepare();
  expect(unavailable.state()).toEqual({ status: 'error', failed: true });
  // A cancelled prepare never becomes a default and still lets the next attempt bind the owner.
  const retried = setup(async name => name === 'speech.prepare' ? settings : undefined);
  await retried.controller.prepare();
  expect(retried.state()).toEqual({ status: 'idle', settings });
});
test('Volcengine reads once, appends streaming subtitles incrementally, keeps highlight across inter-sentence pauses, and fences backward updates', async () => {
  const pending = deferred();
  const x = setup(async name => name === 'speech.prepare' ? { ...settings, provider: 'volcengine' } : name === 'speech.segment' ? pending.promise : undefined);
  const source = '第一句。\n\n**第二句。**';
  const playback = x.controller.play('reply', source);
  await vi.waitFor(() => expect(x.call.mock.calls.find(([name]) => name === 'speech.segment')?.[1].text).toBe('第一句。\n\n第二句。'));
  const event = x.call.mock.calls.find(([name]) => name === 'speech.segment')![1];
  const subtitle = (text: string, startTime: number, endTime: number) => ({ text, words: [{ word: text, startTime, endTime }] });
  x.controller.event('speech.playing', { ...event, subtitles: [subtitle('第一句。', 0, 1)] });
  expect(x.passage).toHaveBeenLastCalledWith(null);
  x.controller.event('speech.position', { ...event, position: 0.25 });
  expect(x.passage).toHaveBeenLastCalledWith({ source, start: 0, end: 3 });
  // Inter-sentence pause does not drop the active highlight.
  x.controller.event('speech.position', { ...event, position: 1.5 });
  expect(x.passage).toHaveBeenLastCalledWith({ source, start: 0, end: 3 });
  // Streaming subtitle arrives while playing, even after the playhead enters its range.
  x.controller.event('speech.position', { ...event, position: 2.5 });
  expect(x.passage).toHaveBeenLastCalledWith({ source, start: 0, end: 3 });
  x.controller.event('speech.subtitle', { ...event, subtitle: subtitle('第二句。', 2, 3) });
  expect(x.passage).toHaveBeenLastCalledWith({ source, start: 3, end: 6 });
  // Backward position or late earlier subtitle never moves the highlight backwards.
  x.controller.event('speech.position', { ...event, position: 0.5 });
  expect(x.passage).toHaveBeenLastCalledWith({ source, start: 3, end: 6 });
  await x.controller.stop();
  x.controller.event('speech.position', { ...event, position: 2.8 });
  expect(x.passage).toHaveBeenLastCalledWith(null);
  pending.resolve();
  expect(await playback).toBe('cancelled');
});
test('Volcengine does not guess a position without subtitles and resumes at the last matched subtitle', async () => {
  const pending = deferred(), resumed = deferred();
  const source = '第一句。\n\n第二句。';
  const x = setup(async (name, value) => name === 'speech.prepare' ? { ...settings, provider: 'volcengine' }
    : name === 'speech.segment' ? value.text === source ? pending.promise : resumed.promise : undefined);
  const segments = () => x.call.mock.calls.filter(([name]) => name === 'speech.segment').map(([, value]) => value);
  const playback = x.controller.play('reply', source);
  await vi.waitFor(() => expect(segments()).toHaveLength(1));
  const cue = { text: '第二句。', words: [{ word: '第二句', startTime: 2, endTime: 3 }] };
  x.controller.event('speech.playing', { ...segments()[0], subtitles: [cue] });
  x.controller.event('speech.position', { ...segments()[0], position: 1 });
  expect(x.passage).toHaveBeenLastCalledWith(null);
  x.controller.event('speech.position', { ...segments()[0], position: 2.2 });
  await x.controller.stop();
  pending.resolve();
  expect(await playback).toBe('cancelled');
  const resume = x.controller.play('reply', source);
  await vi.waitFor(() => expect(segments()).toHaveLength(2));
  expect(segments()[1].text).toBe('第二句。');
  x.controller.event('speech.playing', segments()[1]);
  x.controller.event('speech.position', { ...segments()[1], position: 0 });
  expect(x.passage).toHaveBeenLastCalledWith(null);
  resumed.resolve();
  expect(await resume).toBe('completed');
});
test('shared cleanup strips code/markup/URL; long Unicode is bounded and sequential', async () => {
  const x = setup();
  await x.controller.play('one', '# Header\n```js\nsecretCode()\n```\n**Neutral** https://example.invalid\n\n' + '你好🙂。 '.repeat(220));
  const chunks = x.call.mock.calls.filter(([name]) => name === 'speech.segment').map(([, value]) => value.text as string);
  expect(chunks.length).toBeGreaterThan(3);
  expect(chunks.every(value => value.length <= 280)).toBe(true);
  expect(chunks.join(' ')).not.toMatch(/secretCode|https:|\*\*|```|#/);
  expect(chunks.join(' ')).not.toContain('\uFFFD');
  expect(x.state().status).toBe('idle');
});
test('stop and switching messages fence a late completion without replaying old chunks', async () => {
  const first = deferred();
  const x = setup(async (name, value) => name === 'speech.prepare' ? settings : name === 'speech.segment' && String(value.text).startsWith('First') ? first.promise : undefined);
  const playing = x.controller.play('old', 'First. ' + 'Neutral. '.repeat(100));
  await vi.waitFor(() => expect(x.state().status).toBe('loading'));
  await x.controller.play('new', 'Second response.');
  first.resolve(); await playing;
  expect(x.state().status).toBe('idle');
  const texts = x.call.mock.calls.filter(([name]) => name === 'speech.segment').map(([, v]) => v.text);
  expect(texts).toHaveLength(2);
  expect(texts[1]).toBe('Second response.');
});
test('two rapid play gestures cannot share an operation after asynchronous stop acknowledgement', async () => {
  const stop = deferred();
  let stops = 0;
  const x = setup(async name => name === 'speech.prepare' ? settings : name === 'speech.stop' && ++stops === 1 ? stop.promise : undefined);
  const first = x.controller.play('old', 'First response.');
  await x.controller.play('new', 'Second response.');
  stop.resolve(); await first;
  const segments = x.call.mock.calls.filter(([n]) => n === 'speech.segment');
  expect(segments).toHaveLength(1);
  expect(segments[0][1].text).toBe('Second response.');
});
test('automatically continues a long reply from the failed passage', async () => {
  let count = 0;
  const x = setup(async name => {
    if (name === 'speech.prepare') return settings;
    if (name === 'speech.segment' && ++count === 2) throw new Error('Fixture disconnect');
  });
  const passages = ['First passage.', 'Interrupted passage.', ...Array.from({ length: 30 }, (_, index) => `Following passage ${index}.`)];
  const text = passages.join('\n\n');
  expect(await x.controller.play('one', text)).toBe('completed');
  const spoken = x.call.mock.calls.filter(([n]) => n === 'speech.segment').map(([, v]) => v.text);
  expect(spoken).toEqual([passages[0], passages[1], ...passages.slice(1)]);
  expect(x.playbackFailed).not.toHaveBeenCalled();
  expect(x.controller.canResume('one', text)).toBe(false);
});

test('Volcengine auto-read recovers from the last audible subtitle and continues the remaining text', async () => {
  const initial = deferred();
  let count = 0;
  const x = setup(async name => name === 'speech.prepare' ? { ...settings, provider: 'volcengine' }
    : name === 'speech.segment' && ++count === 1 ? initial.promise : undefined);
  const source = '第一句。\n\n**第二句。**\n\n第三句。';
  const segments = () => x.call.mock.calls.filter(([name]) => name === 'speech.segment').map(([, value]) => value);
  const playback = x.controller.play('reply', source, true, 'auto-read');
  await vi.waitFor(() => expect(segments()).toHaveLength(1));
  const subtitle = (text: string, startTime: number) => ({ text, words: [{ word: text, startTime, endTime: startTime + 1 }] });
  x.controller.event('speech.playing', { ...segments()[0], subtitles: [subtitle('第二句。', 2), subtitle('第三句。', 4)] });
  x.controller.event('speech.position', { ...segments()[0], position: 2.25 });
  expect(x.passage).toHaveBeenLastCalledWith({ source, start: 3, end: 6 });
  initial.reject(new Error('Fixture disconnect'));
  expect(await playback).toBe('completed');
  expect(segments()).toEqual([
    expect.objectContaining({ text: '第一句。\n\n第二句。\n\n第三句。', source: 'auto-read' }),
    expect.objectContaining({ text: '第二句。\n\n第三句。', source: 'auto-read' }),
  ]);
  expect(x.controller.canResume('reply', source)).toBe(false);
});

test('a stalled segment is stopped before retry and its late completion is ignored', async () => {
  vi.useFakeTimers();
  try {
    const stalled = deferred(), resumed = deferred();
    let count = 0;
    const x = setup(async name => name === 'speech.prepare' ? settings
      : name === 'speech.segment' ? ++count === 1 ? stalled.promise : resumed.promise : undefined);
    const play = x.controller.play('reply', 'A stalled passage.');
    await vi.advanceTimersByTimeAsync(46_200);
    expect(x.call.mock.calls.map(([name]) => name)).toEqual(['speech.stop', 'speech.prepare', 'speech.segment', 'speech.stop', 'speech.segment']);
    stalled.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(x.state().status).toBe('loading');
    resumed.resolve();
    expect(await play).toBe('completed');
  } finally {
    vi.useRealTimers();
  }
});

test('a long Volcengine stream keeps playing while its media clock advances and retries when it freezes', async () => {
  vi.useFakeTimers();
  try {
    const pending = deferred();
    let count = 0;
    const x = setup(async name => name === 'speech.prepare' ? { ...settings, provider: 'volcengine' }
      : name === 'speech.segment' && ++count === 1 ? pending.promise : undefined);
    const text = '第一句话。'.repeat(1200) + '接下来开始。';
    const playback = x.controller.play('long', text);
    await vi.advanceTimersByTimeAsync(0);
    const segment = x.call.mock.calls.find(([name]) => name === 'speech.segment')![1];
    const subtitle = { text: '接下来开始。', words: [{ word: '接下来开始', startTime: 300, endTime: 301 }] };
    x.controller.event('speech.playing', { ...segment, subtitles: [subtitle] });
    for (let i = 1; i <= 10; i++) {
      x.controller.event('speech.position', { ...segment, position: i * 30 + 0.5 });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(x.call.mock.calls.filter(([name]) => name === 'speech.segment')).toHaveLength(1);
    }
    await vi.advanceTimersByTimeAsync(46_200);
    expect(await playback).toBe('completed');
    expect(x.call.mock.calls.filter(([name]) => name === 'speech.segment').map(([, value]) => value.text)).toEqual([text, '接下来开始。']);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  ['transient failure', 'Fixture connection lost', 3, 'failed'],
  ['authorization failure', 'tts_http_403', 1, 'failed'],
  ['unavailable native provider', 'unavailable', 1, 'failed'],
  ['cancelled native owner', 'cancelled', 1, 'cancelled'],
])('%s settles once and retains the passage for manual resume', async (_name, reason, attempts, result) => {
  vi.useFakeTimers();
  try {
    let recovered = false;
    const x = setup(async name => {
      if (name === 'speech.prepare') return settings;
      if (name === 'speech.segment' && !recovered) throw new Error(reason);
    });
    const text = 'A passage that can be resumed.';
    const play = x.controller.play('reply', text);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await play).toBe(result);
    expect(x.call.mock.calls.filter(([name]) => name === 'speech.segment')).toHaveLength(attempts);
    expect(x.playbackFailed).toHaveBeenCalledTimes(result === 'failed' ? 1 : 0);
    expect(x.controller.canResume('reply', text)).toBe(true);
    const stopsBeforeResume = x.call.mock.calls.filter(([name]) => name === 'speech.stop').length;
    recovered = true;
    expect(await x.controller.play('reply', text)).toBe('completed');
    expect(x.call.mock.calls.filter(([name]) => name === 'speech.stop')).toHaveLength(stopsBeforeResume);
    expect(x.controller.canResume('reply', text)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test.each(['stop', 'replace', 'invalidate', 'dispose', 'target change'])('%s during recovery retires the pending retry', async action => {
  vi.useFakeTimers();
  try {
    let targetCurrent = true;
    const x = setup(async (name, value) => {
      if (name === 'speech.prepare') return settings;
      if (name === 'speech.segment' && value.text === 'Interrupted.') throw new Error('Fixture connection lost');
    });
    const playback = x.controller.play('original', 'Interrupted.', false, 'manual', () => targetCurrent);
    await vi.advanceTimersByTimeAsync(0);
    if (action === 'stop') await x.controller.stop();
    if (action === 'replace') expect(await x.controller.play('replacement', 'Replacement.')).toBe('completed');
    if (action === 'invalidate') x.controller.event('speech.invalidated', { owner: 'neutral-owner' });
    if (action === 'dispose') await x.controller.dispose();
    if (action === 'target change') targetCurrent = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await playback).toBe('cancelled');
    expect(x.call.mock.calls.filter(([name, value]) => name === 'speech.segment' && value.text === 'Interrupted.')).toHaveLength(1);
    expect(x.playbackFailed).not.toHaveBeenCalled();
    if (action === 'target change') expect(x.state().status).toBe('idle');
  } finally {
    vi.useRealTimers();
  }
});
test.each([false, true])('manual interruption restores the right passage with restart=%s', async restart => {
  const interrupted = deferred(), resumed = deferred();
  let count = 0;
  const x = setup(async name => {
    if (name === 'speech.prepare') return settings;
    if (name === 'speech.segment' && ++count === 2) return interrupted.promise;
    if (name === 'speech.segment' && count === 3) return resumed.promise;
  });
  const text = 'First passage.\n\nSecond passage.\n\nThird passage.';
  const segments = () => x.call.mock.calls.filter(([name]) => name === 'speech.segment').map(([, value]) => value);
  const first = x.controller.play('reply', text);
  await vi.waitFor(() => expect(segments()).toHaveLength(2));
  x.controller.event('speech.playing', segments()[1]);
  await x.controller.stop();
  expect(x.controller.canResume('reply', text)).toBe(true);
  expect(x.controller.canResume('another-reply', text)).toBe(false);
  expect(x.controller.canResume('reply', `${text} Changed.`)).toBe(false);
  interrupted.resolve();
  expect(await first).toBe('cancelled');
  const second = x.controller.play('reply', text, restart);
  await vi.waitFor(() => expect(segments()).toHaveLength(3));
  expect(segments()[2].text).toBe(restart ? 'First passage.' : 'Second passage.');
  // The initial play and the explicit interruption each stop once. Resume reuses
  // that stopped stream, while restart performs the additional stop handshake.
  expect(x.call.mock.calls.filter(([name]) => name === 'speech.stop')).toHaveLength(restart ? 3 : 2);
  x.controller.event('speech.playing', segments()[2]);
  expect(x.passage).toHaveBeenLastCalledWith(restart ? { source: text, start: 0, end: 12 } : { source: text, start: 12, end: 25 });
  resumed.resolve();
  expect(await second).toBe('completed');
  expect(x.controller.canResume('reply', text)).toBe(false);
});
test('Host/background invalidation discards config and resume; stale events and disposal are harmless', async () => {
  const pending = deferred();
  const x = setup(async name => name === 'speech.prepare' ? settings : name === 'speech.segment' ? pending.promise : undefined);
  const play = x.controller.play('one', 'Neutral response.');
  await vi.waitFor(() => expect(x.state().status).toBe('loading'));
  const segment = x.call.mock.calls.find(([name]) => name === 'speech.segment')![1];
  x.controller.event('speech.playing', { owner: 'wrong', revision: segment.revision });
  expect(x.state().status).toBe('loading');
  x.controller.event('speech.playing', segment);
  expect(x.state().status).toBe('playing');
  x.controller.event('speech.invalidated', { owner: 'neutral-owner' });
  expect(x.state()).toEqual({ status: 'unloaded' });
  pending.resolve(); await play;
  expect(x.state().status).toBe('unloaded');
  await x.controller.dispose();
  await x.controller.play('two', 'Do not start.');
  expect(x.call.mock.calls.at(-1)?.[0]).toBe('speech.release');
});
test('summarized mode only invokes the injected model for long replies and cleans its output', async () => {
  const summarize = vi.fn(async () => '**A neutral summary.**');
  const call = vi.fn(async (name: string) => name === 'speech.prepare' ? { ...settings, mode: 'summarized' } : undefined);
  const x = createSpeechController({ owner: 'neutral', current: () => true, call, changed: () => {}, summarize });
  await x.play('one', 'A neutral sentence. '.repeat(80));
  expect(summarize).toHaveBeenCalledTimes(1);
  expect(call).toHaveBeenCalledWith('speech.segment', expect.objectContaining({ text: 'A neutral summary.' }));
});

test('hidden manual controls do not authorize manual playback but explicit auto-read uses the same owner', async () => {
  const x = setup(async name => name === 'speech.prepare' ? { ...settings, visible: false } : undefined);
  expect(await x.controller.play('manual', 'Manual request.')).toBe('unavailable');
  expect(x.call.mock.calls.filter(([name]) => name === 'speech.segment')).toHaveLength(0);
  expect(await x.controller.play('automatic', 'Automatic request.', true, 'auto-read')).toBe('completed');
  expect(x.call.mock.calls.filter(([name]) => name === 'speech.segment')).toEqual([
    ['speech.segment', expect.objectContaining({ owner: 'neutral-owner', source: 'auto-read', text: 'Automatic request.' })],
  ]);
  expect(x.call.mock.calls.filter(([name]) => name === 'speech.prepare')).toHaveLength(1);
});

test('screen-awake uses the speech owner, reports unsupported, and has independent monotonic revisions', async () => {
  const x = setup(async name => name === 'speech.prepare' ? settings : name === 'speech.awake' ? { supported: false, enabled: false } : undefined);
  expect(await x.controller.awake(true)).toBe(false);
  await x.controller.play('one', 'Neutral reply.', true, 'auto-read');
  expect(await x.controller.awake(false)).toBe(false);
  const calls = x.call.mock.calls.filter(([name]) => name === 'speech.awake').map(([, value]) => value);
  expect(calls).toEqual([
    { owner: 'neutral-owner', revision: 1, enabled: true },
    { owner: 'neutral-owner', revision: 2, enabled: false },
  ]);
  expect(x.state().status).toBe('idle');
});

test('disabling awake before prepare completes cannot acquire a late screen assertion', async () => {
  const preparation = deferred();
  const x = setup(async name => name === 'speech.prepare' ? preparation.promise : { supported: true, enabled: true });
  const pending = x.controller.awake(true);
  expect(await x.controller.awake(false)).toBe(false);
  preparation.resolve(settings);
  expect(await pending).toBe(false);
  expect(x.call.mock.calls.filter(([name]) => name === 'speech.awake')).toHaveLength(0);
});

test('late awake acquisition, invalidation and disposal cannot revive an old owner request', async () => {
  const pending = deferred();
  const x = setup(async (name, value) => name === 'speech.prepare' ? settings : name === 'speech.awake' && value.enabled ? pending.promise : { supported: true, enabled: false });
  const first = x.controller.awake(true);
  await vi.waitFor(() => expect(x.call.mock.calls.filter(([name]) => name === 'speech.awake')).toHaveLength(1));
  expect(await x.controller.awake(false)).toBe(false);
  pending.resolve({ supported: true, enabled: true });
  expect(await first).toBe(false);
  x.controller.event('speech.invalidated', { owner: 'neutral-owner' });
  await x.controller.dispose();
  expect(await x.controller.awake(true)).toBe(false);
  expect(x.call.mock.calls.filter(([name]) => name === 'speech.awake').map(([, value]) => value.revision)).toEqual([1, 2]);
  expect(x.call.mock.calls.at(-1)?.[0]).toBe('speech.release');
});

test('awake transport and response failures stay explicit without changing playback state or retrying', async () => {
  const x = setup(async name => name === 'speech.prepare' ? settings : { supported: true, enabled: 'not-a-boolean' });
  await expect(x.controller.awake(true)).rejects.toThrow('Invalid speech awake response');
  expect(x.state().status).toBe('idle');
  expect(x.call.mock.calls.filter(([name]) => name === 'speech.awake')).toHaveLength(1);
  const bad = setup(async name => {
    if (name === 'speech.prepare') return settings;
    throw new Error('Synthetic awake failure');
  });
  await expect(bad.controller.awake(true)).rejects.toThrow('Synthetic awake failure');
  expect(bad.call.mock.calls.filter(([name]) => name === 'speech.awake')).toHaveLength(1);
});
