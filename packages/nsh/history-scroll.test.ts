import { expect, it, vi } from 'vitest';
import { createNativeHistoryScroll } from './history-scroll';

function fixture() {
  let loading = false, error = '', active = true, more = true;
  let time = 0;
  const older = vi.fn(async () => {}), latest = vi.fn(async () => {});
  const atOlderEdge = vi.fn(async () => true);
  const indicator = vi.fn();
  const scroll = createNativeHistoryScroll({ current: () => active, loading: () => loading, more: () => more, error: () => error, loadOlder: older, loadLatest: latest, atOlderEdge, onLoadingVisible: indicator }, () => time);
  const frame = (y: number, height = 3000) => ({ offset: { x: 0, y }, contentSize: { width: 400, height }, size: { width: 400, height: 600 } });
  const pull = () => {
    scroll.onTouchStart({ pageX: 100, pageY: 200, touches: [{}] });
    scroll.onTouchEnd({ pageX: 100, pageY: 240, touches: [] });
  };
  return { scroll, older, latest, atOlderEdge, indicator, frame, pull, time: (value: number) => { time = value; }, loading: (value: boolean) => { loading = value; }, error: (value: string) => { error = value; }, active: (value: boolean) => { active = value; }, more: (value: boolean) => { more = value; } };
}
it('requires older-directed drag intent, consumes one page per gesture, and never re-arms on layout/momentum', async () => {
  const f = fixture(); f.scroll.onLoadMoreAtStart(); f.scroll.onScroll(f.frame(0)); expect(f.older).not.toHaveBeenCalled();
  f.scroll.onScrollDragStart({ offset: { x: 0, y: 1500 } });
  f.scroll.onScroll(f.frame(1300)); expect(f.older).not.toHaveBeenCalled();
  f.scroll.onScroll(f.frame(20)); expect(f.older).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 100; i++) { f.scroll.onLoadMoreAtStart(); f.scroll.onScroll(f.frame(100 - i, 5000)); }
  expect(f.older).toHaveBeenCalledTimes(1);
  await Promise.resolve(); await Promise.resolve();
  f.scroll.onScrollEnd(); f.scroll.onLoadMoreAtStart(); expect(f.older).toHaveBeenCalledTimes(1);
  f.scroll.onScrollDragStart({ offset: { x: 0, y: 100 } }); f.scroll.onScroll(f.frame(20)); expect(f.older).toHaveBeenCalledTimes(2);
});
it('does not queue a gesture that starts during a flight, or load on downward direction', () => {
  const f = fixture(); f.loading(true); f.scroll.onScrollDragStart({ offset: { x: 0, y: 300 } }); f.loading(false);
  f.scroll.onScroll(f.frame(200)); expect(f.older).not.toHaveBeenCalled();
  f.scroll.onScrollDragStart(f.frame(0)); f.scroll.onScroll(f.frame(20)); f.scroll.onLoadMoreAtStart(); expect(f.older).not.toHaveBeenCalled();
});
it('blocks end-of-history and hidden-scope callbacks', () => {
  const f = fixture();
  for (const block of [() => f.more(false), () => { f.more(true); f.active(false); }]) {
    block(); f.scroll.onScrollDragStart(f.frame(300)); f.scroll.onScroll(f.frame(20)); f.scroll.onLoadMoreAtStart();
  }
  expect(f.older).not.toHaveBeenCalled();
  f.scroll.onLoadMore(); expect(f.latest).not.toHaveBeenCalled();
  f.active(true); f.scroll.onLoadMoreAtStart(); expect(f.older).not.toHaveBeenCalled();
});

it('routes a native start callback through the older-drag admission', () => {
  const f = fixture();
  f.scroll.onScrollDragStart(f.frame(100));
  f.loading(true);
  f.scroll.onScroll(f.frame(24));
  f.scroll.onLoadMoreAtStart();
  expect(f.older).not.toHaveBeenCalled();
  f.loading(false);
  f.scroll.onLoadMore();
  expect(f.older).not.toHaveBeenCalled();
  f.scroll.onLoadMoreAtStart();
  expect(f.older).toHaveBeenCalledExactlyOnceWith(true);
});

it('ignores native latest and older callbacks on cold bottom alignment, short mount, and passive tail growth', () => {
  const f = fixture();
  f.scroll.onLoadMore(); f.scroll.onLoadMoreAtStart();
  f.scroll.onScroll(f.frame(0, 580));
  f.scroll.onLoadMore(); f.scroll.onLoadMoreAtStart();
  f.scroll.onScroll(f.frame(2400));
  f.scroll.onLoadMore();
  f.scroll.onScroll(f.frame(2600, 3200));
  f.scroll.onLoadMore(); f.scroll.onScrollEnd();
  expect(f.latest).not.toHaveBeenCalled();
  expect(f.older).not.toHaveBeenCalled();
});

it('refreshes latest once after a real drag away and return, and disarms on reset', () => {
  const f = fixture();
  f.scroll.onScroll(f.frame(2400));
  f.scroll.onScrollDragStart(f.frame(2400));
  f.scroll.onLoadMore();
  f.scroll.onScroll(f.frame(1700));
  f.scroll.onLoadMore(); f.scroll.onScrollEnd();
  expect(f.latest).not.toHaveBeenCalled();

  f.scroll.onScrollDragStart(f.frame(1700));
  f.scroll.onScroll(f.frame(2396));
  f.scroll.onLoadMore(); f.scroll.onLoadMore(); f.scroll.onScrollEnd();
  expect(f.latest).toHaveBeenCalledTimes(1);
  f.scroll.onScroll(f.frame(2600, 3200)); f.scroll.onLoadMore();
  expect(f.latest).toHaveBeenCalledTimes(1);

  f.scroll.onScrollDragStart(f.frame(2600, 3200));
  f.scroll.onScroll(f.frame(2000, 3200));
  f.scroll.reset();
  f.scroll.onScroll(f.frame(2600, 3200)); f.scroll.onLoadMore(); f.scroll.onScrollEnd();
  expect(f.latest).toHaveBeenCalledTimes(1);
});

it('refreshes at scroll end when native has already emitted load more for the current row count', () => {
  const f = fixture();
  f.scroll.onScroll(f.frame(2400)); f.scroll.onLoadMore();
  f.scroll.onScrollDragStart(f.frame(2400));
  f.scroll.onScroll(f.frame(1700)); f.scroll.onScrollEnd();
  f.scroll.onScrollDragStart(f.frame(1700));
  f.scroll.onScroll(f.frame(2400)); f.scroll.onScrollEnd();
  expect(f.latest).toHaveBeenCalledOnce();
});

it('does not treat a layout-only change at a fixed offset as a return to latest', () => {
  const f = fixture();
  f.scroll.onScroll(f.frame(2400));
  f.scroll.onScrollDragStart(f.frame(2400));
  f.scroll.onScroll(f.frame(2000)); f.scroll.onScrollEnd();
  f.scroll.onScroll(f.frame(2000, 2600)); f.scroll.onLoadMore();
  expect(f.latest).not.toHaveBeenCalled();
});

it('an older-directed pull loads a clamped transcript once without offset changes', async () => {
  const f = fixture();
  f.scroll.onScroll(f.frame(0, 600));
  expect(f.older).not.toHaveBeenCalled();
  f.pull(); await Promise.resolve();
  expect(f.older).toHaveBeenCalledExactlyOnceWith(true);
  f.scroll.onLoadMoreAtStart();
  expect(f.older).toHaveBeenCalledTimes(1);
});

it('a gesture already handled by list scrolling does not probe or load again on touch end', async () => {
  const f = fixture();
  f.scroll.onTouchStart({ pageX: 100, pageY: 200, touches: [{}] });
  f.scroll.onScrollDragStart(f.frame(600));
  f.scroll.onScroll(f.frame(20));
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
  f.pull(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  f.time(1499); f.pull(); await Promise.resolve();
  expect(f.older.mock.calls).toEqual([[true]]);
  f.time(1500); f.pull(); await Promise.resolve();
  expect(f.older.mock.calls).toEqual([[true], [false]]);
});

it('allows a clamped pull with rubber-band offsets to request history once', async () => {
  const f = fixture();
  f.scroll.onTouchStart({ pageX: 100, pageY: 200, touches: [{}] });
  f.scroll.onScrollDragStart(f.frame(0, 600));
  f.scroll.onScroll(f.frame(2, 600));
  f.scroll.onTouchEnd({ pageX: 100, pageY: 240, touches: [] });
  await Promise.resolve();
  f.scroll.onLoadMoreAtStart();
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

it('shows a pending request near the older edge and hides it if the reader leaves or the request settles', async () => {
  const f = fixture();
  let finish!: () => void;
  f.older.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  f.scroll.onScrollDragStart({ offset: { x: 0, y: 1500 } });
  f.scroll.onScroll(f.frame(20));
  expect(f.indicator.mock.calls).toEqual([[true]]);
  f.scroll.onScroll(f.frame(600));
  expect(f.indicator.mock.calls).toEqual([[true], [false]]);
  f.scroll.onScroll(f.frame(-20));
  finish(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  expect(f.indicator.mock.calls).toEqual([[true], [false], [true], [false]]);
});

it('confirms a pull at both edges on release and keeps it eligible for a keyed pin', async () => {
  const f = fixture();
  f.older.mockImplementationOnce(() => new Promise(() => {}));
  f.scroll.onScroll(f.frame(0, 600));
  f.scroll.onTouchStart({ pageX: 100, pageY: 200, touches: [{}] });
  f.scroll.onScrollDragStart(f.frame(0, 600));
  f.scroll.onScroll(f.frame(-3, 600));
  expect(f.older).not.toHaveBeenCalled();
  f.scroll.onTouchEnd({ pageX: 100, pageY: 225, touches: [] });
  await Promise.resolve();
  expect(f.older).toHaveBeenCalledOnce();
  expect(f.scroll.atRequestedOlderEdge()).toBe(true);
});

it('holds the clamped edge when a reader pulls during automatic history fill', () => {
  const f = fixture();
  f.loading(true);
  f.scroll.onScrollDragStart(f.frame(0, 600));
  f.scroll.onScroll(f.frame(-19, 600));
  f.scroll.onScroll(f.frame(0, 600));
  f.scroll.onScrollEnd();
  expect(f.older).not.toHaveBeenCalled();
  expect(f.scroll.atRequestedOlderEdge()).toBe(true);
  f.loading(false);
  expect(f.scroll.atRequestedOlderEdge()).toBe(false);
});

it('shows a pull at the clamped edge until the page settles, and clears on reset', async () => {
  const f = fixture();
  f.older.mockImplementation(() => new Promise<void>(() => {}));
  f.pull(); await Promise.resolve();
  expect(f.older).toHaveBeenCalledOnce();
  expect(f.indicator.mock.calls).toEqual([[true]]);
  f.scroll.reset();
  expect(f.indicator.mock.calls).toEqual([[true], [false]]);
});

it('waits for the older end before starting a request, even while native reports load more', async () => {
  const f = fixture();
  f.scroll.onScrollDragStart(f.frame(1500));
  f.scroll.onScroll(f.frame(1300));
  f.scroll.onLoadMoreAtStart();
  f.scroll.onScroll(f.frame(250));
  f.scroll.onLoadMoreAtStart();
  f.scroll.onScroll(f.frame(120));
  expect(f.older).not.toHaveBeenCalled();
  f.scroll.onScroll(f.frame(20));
  expect(f.older).toHaveBeenCalledOnce();
  expect(f.indicator).toHaveBeenCalledExactlyOnceWith(true);
});
