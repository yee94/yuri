import { expect, it, vi } from 'vitest';
import { createNativeReadingHold } from './history-reading-hold';

function fixture(options: { atLatest?: boolean; pinClampedEdge?: boolean } = {}) {
  let keys = ['k0', 'k1', 'k2', 'k3'];
  let position: { index: number; offset: number } | null = { index: 2, offset: 40 };
  let interaction = 0, idle = true;
  const list = { measureScrollPosition: vi.fn(async () => position), scrollToIndex: vi.fn() };
  const hold = createNativeReadingHold({
    list: () => list, indexOf: key => { const index = keys.indexOf(key); return index < 0 ? undefined : index; },
    atLatest: () => options.atLatest ?? false, pinEdge: () => options.pinClampedEdge ?? false,
    keys: () => keys, interaction: () => interaction, idle: () => idle,
    frame: async () => {}, settle: async () => {},
  });
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  return {
    hold, list, flush,
    measure: (measured: { index: number; offset: number }) => { position = measured; },
    commit: (next: string[], measured: { index: number; offset: number } | null) => { keys = next; position = measured; },
    touch: () => { interaction++; },
    setIdle: (value: boolean) => { idle = value; },
  };
}

it('pins the same reading row in the commit that makes a clamped transcript scrollable', async () => {
  const f = fixture({ atLatest: true, pinClampedEdge: true });
  f.measure({ index: 0, offset: -36 });
  const after = await f.hold.prepare();
  const older = Array.from({ length: 20 }, (_, index) => `old${index}`);
  f.commit([...older, 'k0', 'k1', 'k2', 'k3'], { index: 0, offset: -36 });
  after();
  expect(f.list.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 20, viewOffset: 36, animated: false });
});

it.each([0, 0.001, 1])('leaves a native anchor that held its place within %s pt untouched', async drift => {
  const f = fixture();
  const after = await f.hold.prepare();
  f.commit(['old0', 'old1', 'k0', 'k1', 'k2', 'k3'], { index: 4, offset: 40 + drift });
  after(); await f.flush();
  expect(f.list.scrollToIndex).not.toHaveBeenCalled();
});

it('restores the reader row and offset when a commit moved the viewport', async () => {
  const f = fixture();
  const after = await f.hold.prepare();
  // The viewport stayed at the original index when older rows were inserted above it.
  f.commit(['old0', 'old1', 'k0', 'k1', 'k2', 'k3'], { index: 2, offset: 40 });
  f.list.scrollToIndex.mockImplementationOnce(() => f.measure({ index: 4, offset: 40 }));
  after(); await f.flush();
  expect(f.list.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 4, viewOffset: -40, animated: false });
});

it('restores offset drift greater than one point at the correct row', async () => {
  const f = fixture();
  const after = await f.hold.prepare();
  f.commit(['old0', 'k0', 'k1', 'k2', 'k3'], { index: 3, offset: 38.5 });
  f.list.scrollToIndex.mockImplementationOnce(() => f.measure({ index: 3, offset: 40 }));
  after(); await f.flush();
  expect(f.list.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 3, viewOffset: -40, animated: false });
});

it('keeps the existing anchor index when a new row is appended below it', async () => {
  const f = fixture();
  const after = await f.hold.prepare();
  f.commit(['k0', 'k1', 'k2', 'k3', 'new'], { index: 2, offset: 40 });
  after(); await f.flush();
  expect(f.list.scrollToIndex).not.toHaveBeenCalled();
});

it('uses native anchoring for a reader at the older edge of an already scrollable list', async () => {
  const f = fixture({ pinClampedEdge: true });
  const after = await f.hold.prepare();
  f.commit(['old0', 'k0', 'k1', 'k2', 'k3'], { index: 3, offset: 40 });
  after(); await f.flush();
  expect(f.list.scrollToIndex).not.toHaveBeenCalled();
});

it('never fights the user: a touch or scroll after the capture wins', async () => {
  for (const interrupt of ['touch', 'busy'] as const) {
    const f = fixture();
    const after = await f.hold.prepare();
    f.commit(['old0', 'k0', 'k1', 'k2', 'k3'], { index: 0, offset: 0 });
    if (interrupt === 'touch') f.touch(); else f.setIdle(false);
    after(); await f.flush();
    expect(f.list.scrollToIndex).not.toHaveBeenCalled();
  }
});

it('does nothing while following the newest rows, or after cancel', async () => {
  const latest = fixture({ atLatest: true });
  (await latest.hold.prepare())();
  await latest.flush();
  expect(latest.list.measureScrollPosition).not.toHaveBeenCalled();
  const f = fixture();
  const after = await f.hold.prepare();
  f.commit(['old0', 'k0', 'k1', 'k2', 'k3'], { index: 0, offset: 0 });
  f.hold.cancel(); after(); await f.flush();
  expect(f.list.scrollToIndex).not.toHaveBeenCalled();
});

it('discards a measurement if a new touch started while capturing it', async () => {
  const f = fixture();
  let finish!: (position: { index: number; offset: number }) => void;
  f.list.measureScrollPosition.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = f.hold.prepare();
  f.touch();
  finish({ index: 2, offset: 40 });
  const after = await pending;
  f.commit(['older', 'k0', 'k1', 'k2', 'k3'], { index: 0, offset: 0 });
  after(); await f.flush();
  expect(f.list.scrollToIndex).not.toHaveBeenCalled();
});
