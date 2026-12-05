import type { GestureResponderEvent } from 'nsh';
import { expect, test, vi } from 'vitest';
import { createComposerOutsideTap, createNativeChatChrome } from './chat-chrome';

const frame = (distance: number, content = 5000, height = 700) => ({ offset: { y: content - height - distance }, contentSize: { height: content }, size: { height } });

function touch(timestamp: number, pageX: number, count: number): GestureResponderEvent {
  const point = { identifier: 1, pageX, pageY: 100, timestamp, coalesced: [] };
  return { ...point, touches: Array.from({ length: count }, () => point) } as GestureResponderEvent;
}

test('an outside tap blurs the active composer once, on release', () => {
  const blur = vi.fn();
  const tap = createComposerOutsideTap(() => true, blur);
  tap.onTouchStartCapture(touch(0, 50, 1));
  expect(blur).not.toHaveBeenCalled();
  tap.onTouchEndCapture(touch(100, 53, 0));
  tap.onTouchEndCapture(touch(110, 53, 0));
  expect(blur).toHaveBeenCalledTimes(1);
});

test('outside drags, holds, multitouch and cancelled or stale touches leave focus alone', () => {
  const blur = vi.fn();
  let active = true;
  const tap = createComposerOutsideTap(() => active, blur);
  const start = () => tap.onTouchStartCapture(touch(0, 50, 1));
  const end = (timestamp = 100) => tap.onTouchEndCapture(touch(timestamp, 50, 0));
  start();
  tap.onTouchMoveCapture(touch(25, 70, 1));
  end();
  start();
  end(500);
  start();
  tap.onTouchStartCapture(touch(20, 53, 2));
  end();
  start();
  tap.onTouchCancelCapture();
  end();
  start();
  active = false;
  end();
  expect(blur).not.toHaveBeenCalled();
});

test('reading history hides the header and accessories until the List returns to latest', () => {
  const publish = vi.fn();
  const onReadHistory = vi.fn();
  const chrome = createNativeChatChrome(publish, onReadHistory);
  chrome.scroll(frame(0));
  chrome.begin(frame(0));
  chrome.scroll(frame(10));
  expect(publish.mock.lastCall?.[0].dock).toBeGreaterThan(0);
  chrome.end(frame(15));
  expect(publish).toHaveBeenLastCalledWith({ dock: 1 });
  expect(onReadHistory).not.toHaveBeenCalled();
  chrome.begin(frame(15));
  chrome.scroll(frame(40));
  chrome.scroll(frame(200));
  chrome.end();
  expect(onReadHistory).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenLastCalledWith({ dock: 1 });
  chrome.scroll(frame(0));
  expect(publish).toHaveBeenLastCalledWith({ dock: 0 });
});

test('streaming, viewport changes and older page adoption do not start a collapse', () => {
  const publish = vi.fn();
  const chrome = createNativeChatChrome(publish);
  chrome.scroll(frame(0));
  chrome.scroll(frame(200));
  chrome.begin(frame(200));
  chrome.scroll(frame(800, 7000));
  chrome.scroll(frame(900, 7000, 400));
  expect(publish).not.toHaveBeenCalled();
});

test('rubber-banding a short transcript keeps the dock and editor in place', () => {
  const publish = vi.fn(), onReadHistory = vi.fn();
  const chrome = createNativeChatChrome(publish, onReadHistory);
  const short = { ...frame(0, 680), offset: { y: 0 } };
  chrome.scroll(short);
  chrome.begin(short);
  chrome.scroll({ ...short, offset: { y: -75 } });
  chrome.end(short);
  expect(publish).not.toHaveBeenCalled();
  expect(onReadHistory).not.toHaveBeenCalled();
  expect(chrome.atLatest()).toBe(true);
});

test('50 identical scroll frames publish no extra presentation work', () => {
  const publish = vi.fn();
  const chrome = createNativeChatChrome(publish);
  chrome.scroll(frame(0));
  chrome.begin(frame(0));
  chrome.scroll(frame(200));
  for (let index = 0; index < 50; index++) chrome.scroll(frame(200));
  expect(publish).toHaveBeenCalledExactlyOnceWith({ dock: 1 });
});

test('send row expansion is eligible only at the resting latest edge', () => {
  const chrome = createNativeChatChrome(() => {});
  expect(chrome.atLatest()).toBe(true);
  chrome.scroll(frame(40));
  expect(chrome.atLatest()).toBe(false);
  chrome.begin(frame(40));
  chrome.scroll(frame(0));
  expect(chrome.atLatest()).toBe(false);
  chrome.end();
  expect(chrome.atLatest()).toBe(true);
});
