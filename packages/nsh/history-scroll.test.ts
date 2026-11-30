import { expect, it, vi } from 'vitest';
import { createNativeHistoryScroll } from './history-scroll';

function fixture() {
  let loading = false, error = '', active = true, more = true;
  let time = 0;
  const older = vi.fn(async () => {}), latest = vi.fn(async () => {});
  const feedback = vi.fn();
  const atOlderEdge = vi.fn(async () => true);
  const scroll = createNativeHistoryScroll({ current: () => active, loading: () => loading, more: () => more, error: () => error, loadOlder: older, loadLatest: latest, atOlderEdge, onOlderRequested: feedback }, () => time);
  const frame = (y: number, height = 3000) => ({ offset: { x: 0, y }, contentSize: { width: 400, height }, size: { width: 400, height: 600 } });
  const pull = () => {
    scroll.onTouchStart({ pageX: 100, pageY: 200, touches: [{}] });
    scroll.onTouchEnd({ pageX: 100, pageY: 240, touches: [] });
  };
  return { scroll, older, latest, feedback, atOlderEdge, frame, pull, time: (value: number) => { time = value; }, loading: (value: boolean) => { loading = value; }, error: (value: string) => { error = value; }, active: (value: boolean) => { active = value; }, more: (value: boolean) => { more = value; } };
}
it('requires older-directed drag intent, consumes one page per gesture, and never re-arms on layout/momentum', () => {
  const f = fixture(); f.scroll.onLoadMore(); f.scroll.onScroll(f.frame(0)); expect(f.older).not.toHaveBeenCalled();
  f.scroll.onScrollDragStart({ offset: { x: 0, y: 1500 } });
  f.scroll.onScroll(f.frame(1300)); expect(f.older).not.toHaveBeenCalled();
  f.scroll.onScroll(f.frame(1200)); expect(f.older).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 100; i++) { f.scroll.onLoadMore(); f.scroll.onScroll(f.frame(100 - i, 5000)); }
  expect(f.older).toHaveBeenCalledTimes(1);
  expect(f.feedback).toHaveBeenCalledTimes(1);
  f.scroll.onScrollEnd(); f.scroll.onLoadMore(); expect(f.older).toHaveBeenCalledTimes(1);
  f.scroll.onScrollDragStart({ offset: { x: 0, y: 100 } }); f.scroll.onScroll(f.frame(90)); expect(f.older).toHaveBeenCalledTimes(2);
});
it('does not queue a gesture that starts during a flight, or load on downward direction', () => {
  const f = fixture(); f.loading(true); f.scroll.onScrollDragStart({ offset: { x: 0, y: 300 } }); f.loading(false);
  f.scroll.onScroll(f.frame(200)); expect(f.older).not.toHaveBeenCalled();
  f.scroll.onScrollDragStart({ offset: { x: 0, y: 100 } }); f.scroll.onScroll(f.frame(150)); f.scroll.onLoadMore(); expect(f.older).not.toHaveBeenCalled();
});
it('blocks end-of-history and hidden-scope callbacks', () => {
  const f = fixture();
  for (const block of [() => f.more(false), () => { f.more(true); f.active(false); }]) {
    block(); f.scroll.onScrollDragStart({ offset: { x: 0, y: 300 } }); f.scroll.onScroll(f.frame(200)); f.scroll.onLoadMore();
  }
  expect(f.older).not.toHaveBeenCalled(); f.scroll.onLoadMoreAtStart(); expect(f.latest).not.toHaveBeenCalled();
  f.active(true); f.scroll.onLoadMoreAtStart(); expect(f.latest).toHaveBeenCalledTimes(1);
  expect(f.feedback).not.toHaveBeenCalled();
});

it('an older-directed pull loads a clamped transcript once without offset changes', async () => {
  const f = fixture();
  f.scroll.onScroll(f.frame(0));
  expect(f.older).not.toHaveBeenCalled();
  f.pull(); await Promise.resolve();
  expect(f.older).toHaveBeenCalledExactlyOnceWith(true);
  expect(f.feedback).toHaveBeenCalledTimes(1);
  f.scroll.onLoadMore();
  expect(f.older).toHaveBeenCalledTimes(1);
});

it('a gesture already handled by list scrolling does not probe or load again on touch end', async () => {
  const f = fixture();
  f.scroll.onTouchStart({ pageX: 100, pageY: 200, touches: [{}] });
  f.scroll.onScrollDragStart(f.frame(600));
  f.scroll.onScroll(f.frame(500));
  f.scroll.onTouchEnd({ pageX: 100, pageY: 300, touches: [] });
  await Promise.resolve();
  expect(f.atOlderEdge).not.toHaveBeenCalled();
  expect(f.older).toHaveBeenCalledExactlyOnceWith(true);
});

it('discards edge measurements when the edge is offscreen or the page retires', async () => {
  const f = fixture();
  f.atOlderEdge.mockResolvedValueOnce(false);
  f.pull(); await Promise.resolve();
  f.pull(); f.scroll.reset();
  await Promise.resolve();
  expect(f.older).not.toHaveBeenCalled();
});

it('a new pull can retry after the cooldown without reopening the same gesture', async () => {
  const f = fixture();
  f.older.mockImplementationOnce(async () => { f.error('offline'); });
  f.pull(); await Promise.resolve(); await Promise.resolve();
  f.time(1499); f.pull(); await Promise.resolve();
  expect(f.older.mock.calls).toEqual([[true]]);
  f.time(1500); f.pull(); await Promise.resolve();
  expect(f.older.mock.calls).toEqual([[true], [false]]);
  expect(f.feedback).toHaveBeenCalledTimes(2);
});

it('allows a clamped pull with rubber-band offsets to request history once', async () => {
  const f = fixture();
  f.scroll.onTouchStart({ pageX: 100, pageY: 200, touches: [{}] });
  f.scroll.onScrollDragStart(f.frame(0));
  f.scroll.onScroll(f.frame(2));
  f.scroll.onTouchEnd({ pageX: 100, pageY: 240, touches: [] });
  await Promise.resolve();
  f.scroll.onLoadMore();
  expect(f.atOlderEdge).toHaveBeenCalledOnce();
  expect(f.older).toHaveBeenCalledOnce();
});

it('holds a received prepend through a drag, then releases on rest or reset', async () => {
  const f = fixture();
  const adopted = vi.fn();
  f.scroll.onScrollDragStart(f.frame(600));
  const pending = f.scroll.waitForRest();
  expect(pending).toBeDefined();
  expect(f.scroll.waitForRest()).toBe(pending);
  void pending?.then(adopted);
  f.scroll.onTouchCancel(); await Promise.resolve();
  expect(adopted).not.toHaveBeenCalled();
  f.scroll.onScrollEnd(); await pending;
  expect(adopted).toHaveBeenCalledOnce();
  f.scroll.onTouchStart({ pageX: 100, pageY: 200, touches: [{}] });
  const next = f.scroll.waitForRest();
  expect(next).toBeDefined();
  f.scroll.reset(); await next;
  expect(f.scroll.waitForRest()).toBeUndefined();
});
