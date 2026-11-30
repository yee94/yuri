import { afterEach, expect, test, vi } from 'vitest';
import { applySessionContent, type Message, type RuntimeEvent } from './model';

const device = vi.hoisted(() => ({ platform: { os: 'ios' }, lifecycle: vi.fn(() => 'active'), selection: vi.fn() }));
vi.mock('nsh', () => ({ platform: device.platform, lifecycle: device.lifecycle }));
vi.mock('nsh/mobile', () => ({ Haptics: { selection: device.selection } }));

async function harness() {
  vi.resetModules();
  device.lifecycle.mockReturnValue('active');
  device.platform.os = 'ios';
  device.selection.mockClear();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const { chatPressFeedback, chatStreamFeedback } = await import('./chat-haptics');
  let previous: Message | undefined;
  function adopt(type: string, body: RuntimeEvent['body'] = {}, showReasoning = true) {
    const event: RuntimeEvent = { type, key: 'chat', directory: '/fixture', body: { assistantMessageID: 'message', ...body } };
    const next = applySessionContent(previous, event);
    if (next && next !== previous) chatStreamFeedback(event, previous, () => showReasoning);
    previous = next;
  }
  return { adopt, clock, chatPressFeedback };
}

afterEach(() => vi.restoreAllMocks());

test('only the first visible update of each reasoning or tool part pulses', async () => {
  const { adopt, clock } = await harness();
  adopt('session.reasoning.started', { ordinal: 0 });
  adopt('session.reasoning.delta', { ordinal: 0, delta: ' ' });
  expect(device.selection).not.toHaveBeenCalled();
  adopt('session.reasoning.delta', { ordinal: 0, delta: 'first' });
  clock.mockReturnValue(1100);
  adopt('session.reasoning.delta', { ordinal: 0, delta: ' more' });
  adopt('session.reasoning.ended', { ordinal: 0, text: 'first more' });
  adopt('session.reasoning.delta', { ordinal: 1, delta: 'hidden' }, false);
  expect(device.selection).toHaveBeenCalledTimes(1);
  adopt('session.tool.input.started', { id: 'tool', name: 'read' });
  clock.mockReturnValue(1200);
  adopt('session.tool.called', { id: 'tool', input: {} });
  expect(device.selection).toHaveBeenCalledTimes(2);
});

test('streaming text is bounded and taps retain immediate feedback', async () => {
  const { adopt, clock, chatPressFeedback } = await harness();
  for (let i = 0; i < 2000; i++) {
    clock.mockReturnValue(1000 + i / 10);
    adopt('session.text.delta', { delta: 'x' });
  }
  expect(device.selection).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(1749);
  adopt('session.text.delta', { delta: 'x' });
  expect(device.selection).toHaveBeenCalledTimes(1);
  chatPressFeedback();
  clock.mockReturnValue(1750);
  adopt('session.text.delta', { delta: 'x' });
  expect(device.selection).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(1809);
  adopt('session.text.delta', { delta: 'x' });
  chatPressFeedback();
  expect(device.selection).toHaveBeenCalledTimes(4);
});

test('native feedback is limited to foreground iOS and Android', async () => {
  const { adopt, chatPressFeedback } = await harness();
  device.lifecycle.mockReturnValue('background');
  chatPressFeedback();
  adopt('session.text.delta', { delta: 'background' });
  device.lifecycle.mockReturnValue('active');
  device.platform.os = 'macos';
  chatPressFeedback();
  expect(device.selection).not.toHaveBeenCalled();
  device.platform.os = 'android';
  chatPressFeedback();
  expect(device.selection).toHaveBeenCalledTimes(1);
});
