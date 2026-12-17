import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProjectsSessionDrag, type ProjectsSessionDragProjection } from './projects-order-touch';

const touch = (y: number, x = 20, count = 1, identifier = 1) => ({ identifier, pageX: x, pageY: y, touches: Array.from({ length: count }, (_, i) => ({ identifier: i + 1 })) });
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function fixture(count = 3) {
  let generation = 1, current = true, offset = 0, locked = false, max = 1000;
  const members = Array.from({ length: count }, (_, i) => `s${i}`);
  const frames = members.map((id, i) => ({ id, y: i * 68, height: i % 2 ? 80 : 48 }));
  // Variable natural row heights with 12pt gaps.
  for (let i = 1; i < frames.length; i++) frames[i]!.y = frames[i - 1]!.y + frames[i - 1]!.height + 12;
  const measures = frames.map(frame => vi.fn(async () => ({ pagePosition: { x: 12, y: frame.y }, bounds: { size: { width: 300, height: frame.height } } })));
  const geometry = new Map(members.map((id, i) => [id, { measure: measures[i]! }]));
  const ids = vi.fn(() => [...members]), commit = vi.fn(), changed = vi.fn<(value: ProjectsSessionDragProjection | null) => void>();
  const scrollTo = vi.fn((y: number) => { offset = y; });
  const viewport = vi.fn(async () => ({ top: 0, height: 200 }));
  const release = vi.fn(() => { locked = false; });
  const claim = vi.fn(() => { if (locked) return null; locked = true; return release; });
  const options = { ids, geometry, current: () => current, generation: () => generation, changed, commit,
    scroll: { viewport, offset: () => offset, max: () => max, scrollTo, claim } };
  const drag = createProjectsSessionDrag(options);
  return { drag, options, commit, changed, measures, viewport, ids, members, geometry, frames, scrollTo, release, claim,
    retire: () => { generation++; }, hide: () => { current = false; }, offset: (y: number) => { offset = y; }, max: (value: number) => { max = value; }, locked: () => locked,
    last: () => changed.mock.calls.at(-1)?.[0], hold: async (id = 's0', y = 24) => { drag.start(id, touch(y)); await vi.advanceTimersByTimeAsync(350); await settle(); } };
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('homepage body hold-to-sort production owner', () => {
  it('does not lock scrolling, measure rows or suppress a delayed tap until a post-hold vertical move', async () => {
    const f = fixture(500);
    const drag = createProjectsSessionDrag({ ...f.options, holdMovePx: 4 });
    drag.start('s0', touch(24));
    drag.move('s0', touch(28));
    await vi.advanceTimersByTimeAsync(600);
    drag.move('s0', touch(30));
    drag.finish('s0', touch(30, 20, 0));
    expect(drag.consumeClick('s0')).toBe(false);
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.viewport).not.toHaveBeenCalled();
    expect(f.changed).not.toHaveBeenCalled();
    expect(f.measures.every(measure => measure.mock.calls.length === 0)).toBe(true);
  });
  it('lets native press handling decide small pre-hold drift after sorting is disarmed', async () => {
    const f = fixture();
    const drag = createProjectsSessionDrag({ ...f.options, holdMovePx: 4 });
    drag.start('s0', touch(24));
    drag.move('s0', touch(31));
    await vi.advanceTimersByTimeAsync(500);
    drag.finish('s0', touch(31, 20, 0));
    expect(drag.consumeClick('s0')).toBe(false);
    expect(f.claim).not.toHaveBeenCalled();
  });

  it('signals a lift only once per visible drag and never for a stationary hold', async () => {
    const f = fixture(), onLift = vi.fn();
    const drag = createProjectsSessionDrag({ ...f.options, holdMovePx: 4, onLift });
    drag.start('s0', touch(24));
    await vi.advanceTimersByTimeAsync(500);
    drag.finish('s0', touch(24, 20, 0));
    expect(onLift).not.toHaveBeenCalled();
    for (const count of [1, 2]) {
      drag.start('s0', touch(24));
      await vi.advanceTimersByTimeAsync(350);
      drag.move('s0', touch(30));
      await settle();
      for (let y = 31; y <= 120; y++) drag.move('s0', touch(y));
      drag.cancel();
      expect(onLift).toHaveBeenCalledTimes(count);
    }
  });

  it('commits a deliberate post-hold drag even when release precedes measurement', async () => {
    const f = fixture();
    const drag = createProjectsSessionDrag({ ...f.options, holdMovePx: 4 });
    drag.start('s0', touch(24));
    await vi.advanceTimersByTimeAsync(350);
    drag.move('s0', touch(28));
    expect(drag.claimed('s0')).toBe(true);
    drag.finish('s0', touch(100, 20, 0));
    await settle();
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('s0', 's1', f.members);
    expect(drag.consumeClick('s0')).toBe(true);
    expect(f.locked()).toBe(false);
  });
  it('arms at 350ms, measures natural rectangles once and takes native scrolling only after hold', async () => {
    const f = fixture(); f.drag.start('s0', touch(24));
    await vi.advanceTimersByTimeAsync(349); expect(f.claim).not.toHaveBeenCalled(); expect(f.measures[0]).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); await settle();
    expect(f.drag.claimed('s0')).toBe(true); expect(f.last()).toMatchObject({ id: 's0', x: 12, y: 0, width: 300, height: 48 });
    expect(f.claim).toHaveBeenCalledOnce(); expect(f.viewport).toHaveBeenCalledOnce(); f.measures.forEach(measure => expect(measure).toHaveBeenCalledOnce());
    f.drag.dispose(); expect(f.release).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
  });
  it.each([[0, 7], [7, 0], [5, 5]])('lets a quick swipe/scroll exceeding 6pt cancel the candidate (%s,%s)', async (dx, dy) => {
    const f = fixture(); f.drag.start('s0', touch(24)); f.drag.move('s0', touch(24 + dy, 20 + dx));
    await vi.advanceTimersByTimeAsync(500);
    expect(f.claim).not.toHaveBeenCalled(); expect(f.commit).not.toHaveBeenCalled(); expect(f.drag.claimed('s0')).toBe(false); expect(vi.getTimerCount()).toBe(0);
  });
  it('keeps the 6pt tolerance inclusive and does not turn a tap into a menu or drag', async () => {
    const f = fixture(); f.drag.start('s0', touch(24)); f.drag.move('s0', touch(30));
    f.drag.finish('s0', touch(30, 20, 0)); await vi.advanceTimersByTimeAsync(500);
    expect(f.drag.consumeClick('s0')).toBe(false); expect(f.commit).not.toHaveBeenCalled(); expect(f.claim).not.toHaveBeenCalled();
  });
  it('drops against measured variable heights, shifts siblings, and suppresses only the drag click', async () => {
    const f = fixture(); await f.hold();
    f.drag.move('s0', touch(100));
    expect(f.last()?.over).toBe('s1'); expect(f.last()?.shifts.get('s1')).toBe(-60);
    f.drag.finish('s0', touch(100, 20, 0)); f.drag.finish('s0', touch(100, 20, 0));
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('s0', 's1', ['s0', 's1', 's2']);
    expect(f.drag.consumeClick('s0')).toBe(true); expect(f.drag.consumeClick('s0')).toBe(false); expect(f.locked()).toBe(false);
  });
  it('does not shift dimensions or recompute sibling shifts until the closest target changes', async () => {
    const f = fixture(); await f.hold(); f.drag.move('s0', touch(100)); const shifts = f.last()?.shifts;
    f.drag.move('s0', touch(101)); expect(f.last()?.shifts).toBe(shifts); expect(f.last()).toMatchObject({ x: 12, width: 300, height: 48 });
    f.drag.dispose();
  });
  it.each(['generation', 'hide', 'cancel', 'dispose', 'membership', 'order', 'multitouch', 'finger'])('cancels %s without a write or a stranded scroll lock', async reason => {
    const f = fixture(); await f.hold(); f.drag.move('s0', touch(100));
    if (reason === 'generation') f.retire();
    if (reason === 'hide') f.hide();
    if (reason === 'cancel') f.drag.cancel();
    if (reason === 'dispose') f.drag.dispose();
    if (reason === 'membership') { f.members.pop(); f.drag.reconcile(f.members); }
    if (reason === 'order') { f.members.reverse(); f.drag.reconcile(f.members); }
    if (reason === 'multitouch') f.drag.move('s0', touch(100, 20, 2));
    if (reason === 'finger') f.drag.move('s0', touch(100, 20, 1, 2));
    f.drag.finish('s0', touch(100, 20, 0)); await vi.advanceTimersByTimeAsync(50);
    expect(f.commit).not.toHaveBeenCalled(); expect(f.locked()).toBe(false); expect(vi.getTimerCount()).toBe(0);
  });
  it('rejects missing geometry and never falls back to a guessed row stride', async () => {
    const f = fixture(); f.geometry.delete('s1'); await f.hold();
    expect(f.drag.claimed('s0')).toBe(false); expect(f.locked()).toBe(false); expect(f.commit).not.toHaveBeenCalled();
  });
  it('allows native rounding at adjacent row edges and still rejects overlapping rows', async () => {
    const adjacent = fixture(2);
    Object.assign(adjacent.frames[0]!, { y: 391, height: 42.33333206176758 });
    Object.assign(adjacent.frames[1]!, { y: 433.33331298828125, height: 42.33333206176758 });
    adjacent.viewport.mockResolvedValue({ top: 0, height: 874 });
    await adjacent.hold('s0', 412);
    adjacent.drag.finish('s0', touch(454, 20, 0));
    expect(adjacent.commit).toHaveBeenCalledExactlyOnceWith('s0', 's1', ['s0', 's1']);

    const overlapping = fixture(2);
    overlapping.frames[1]!.y = 45;
    await overlapping.hold();
    overlapping.drag.finish('s0', touch(100, 20, 0));
    expect(overlapping.commit).not.toHaveBeenCalled();
    expect(overlapping.locked()).toBe(false);
  });
  it('does not let late measurement revive a released, closed, or newer gesture', async () => {
    const f = fixture(); let resolve!: (value: Awaited<ReturnType<typeof f.viewport>>) => void;
    f.viewport.mockImplementation(() => new Promise(done => { resolve = done; }));
    f.drag.start('s0', touch(24)); await vi.advanceTimersByTimeAsync(350);
    f.drag.finish('s0', touch(100, 20, 0)); f.drag.start('s1', touch(100));
    resolve({ top: 0, height: 200 }); await settle();
    expect(f.changed).not.toHaveBeenCalled(); expect(f.commit).not.toHaveBeenCalled(); expect(f.locked()).toBe(false); f.drag.dispose();
  });
  it('has a bounded move/drop budget with 500 loaded rows and 240 moves', async () => {
    const f = fixture(500); await f.hold(); const reads = f.ids.mock.calls.length;
    for (let i = 0; i < 240; i++) f.drag.move('s0', touch(100 + i / 1000));
    expect(f.ids).toHaveBeenCalledTimes(reads); f.measures.forEach(measure => expect(measure).toHaveBeenCalledOnce());
    expect(f.commit).not.toHaveBeenCalled(); f.drag.finish('s0', touch(100, 20, 0)); expect(f.commit).toHaveBeenCalledOnce();
  });
  it('scrolls at the measured viewport edge and updates collision from adopted scroll offset while the finger stays held', async () => {
    const f = fixture(12); await f.hold(); f.drag.move('s0', touch(190));
    await vi.advanceTimersByTimeAsync(16); const initial = f.last()?.over;
    expect(f.scrollTo).toHaveBeenCalledOnce(); expect(f.scrollTo.mock.calls[0]![0]).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(320); expect(f.last()?.over).not.toBe(initial);
    f.drag.finish('s0', touch(190, 20, 0)); expect(f.commit).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
  });
  it('awaits actual native offset before issuing another scroll command', async () => {
    const f = fixture(12); f.scrollTo.mockImplementation(() => {}); await f.hold(); f.drag.move('s0', touch(190));
    await vi.advanceTimersByTimeAsync(160); expect(f.scrollTo).toHaveBeenCalledOnce();
    f.offset(f.scrollTo.mock.calls[0]![0]); await vi.advanceTimersByTimeAsync(16); expect(f.scrollTo).toHaveBeenCalledTimes(2);
    f.drag.cancel();
  });
  it('includes the final adopted scroll ACK in collision even before the next frame timer', async () => {
    const f = fixture(); await f.hold(); f.drag.move('s0', touch(100)); expect(f.last()?.over).toBe('s1');
    f.offset(100); f.drag.finish('s0', touch(100, 20, 0));
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('s0', 's2', ['s0', 's1', 's2']);
  });
  it('includes the release coordinate when the final move callback was coalesced', async () => {
    const f = fixture(); await f.hold(); f.drag.move('s0', touch(30)); f.drag.finish('s0', touch(100, 20, 0));
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('s0', 's1', ['s0', 's1', 's2']);
  });
  it('clamps top and bottom autoscroll and does not run an idle hold loop', async () => {
    const f = fixture(); f.max(0); await f.hold(); f.drag.move('s0', touch(190)); await vi.advanceTimersByTimeAsync(64);
    expect(f.scrollTo).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0); f.drag.cancel();
    const top = fixture(); top.offset(100); await top.hold('s1', 100); top.drag.move('s1', touch(10)); await vi.advanceTimersByTimeAsync(16);
    expect(top.scrollTo.mock.calls[0]![0]).toBeLessThan(100); top.drag.cancel();
  });
  it('keeps independent scopes and refuses another group while the root scroll is owned', async () => {
    const f = fixture(); await f.hold();
    const otherCommit = vi.fn(), other = createProjectsSessionDrag({ ...f.options, ids: () => ['x', 'y'], commit: otherCommit });
    other.start('x', touch(20)); await vi.advanceTimersByTimeAsync(350);
    expect(other.claimed('x')).toBe(false); other.finish('x', touch(120, 20, 0)); expect(otherCommit).not.toHaveBeenCalled();
    expect(f.locked()).toBe(true); f.drag.cancel(); other.dispose();
  });
  it('does not arm a single-row or foreign-identity list', async () => {
    const f = fixture(1); await f.hold(); expect(f.claim).not.toHaveBeenCalled();
    const other = fixture(); await other.hold('foreign'); expect(other.claim).not.toHaveBeenCalled();
  });
});

describe('desktop mouse distance activation and virtualized list geometry', () => {
  const mouseTouch = (y: number, x = 20, count = 1, extra?: { pointerType?: 'mouse' | 'touch' | 'pen'; modifiers?: { control?: boolean } }) => ({
    identifier: 1,
    pageX: x,
    pageY: y,
    touches: Array.from({ length: count }, (_, i) => ({ identifier: i + 1 })),
    ...extra,
  });

  it('activates mouse drag at 8pt distance without a hold delay and lets clicks under 8pt through', async () => {
    const f = fixture();
    const drag = createProjectsSessionDrag({ ...f.options, activation: 'auto', distancePx: 8 });

    // Small movement under 8pt stays a plain click.
    drag.start('s0', mouseTouch(24, 20, 1, { pointerType: 'mouse' }));
    drag.move('s0', mouseTouch(31, 20, 1, { pointerType: 'mouse' }));
    expect(drag.claimed('s0')).toBe(false);
    expect(f.claim).not.toHaveBeenCalled();
    drag.finish('s0', mouseTouch(31, 20, 0, { pointerType: 'mouse' }));
    expect(drag.consumeClick('s0')).toBe(false);
    expect(f.commit).not.toHaveBeenCalled();

    // Movement >= 8pt activates immediately with zero hold timer.
    drag.start('s0', mouseTouch(24, 20, 1, { pointerType: 'mouse' }));
    drag.move('s0', mouseTouch(32, 20, 1, { pointerType: 'mouse' }));
    expect(drag.claimed('s0')).toBe(true);
    expect(f.claim).toHaveBeenCalledOnce();
    await settle();
    drag.move('s0', mouseTouch(104, 20, 1, { pointerType: 'mouse' }));
    expect(f.last()?.over).toBe('s1');
    drag.finish('s0', mouseTouch(104, 20, 0, { pointerType: 'mouse' }));
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('s0', 's1', ['s0', 's1', 's2']);
    expect(drag.consumeClick('s0')).toBe(true);
    drag.dispose();
  });

  it('ignores Ctrl+Click mouse events and preserves 350ms hold for touch pointers in auto mode', async () => {
    const f = fixture();
    const drag = createProjectsSessionDrag({ ...f.options, activation: 'auto', distancePx: 8 });

    // macOS Ctrl+Click opens context menu instead of starting a drag.
    drag.start('s0', mouseTouch(24, 20, 1, { pointerType: 'mouse', modifiers: { control: true } }));
    drag.move('s0', mouseTouch(80, 20, 1, { pointerType: 'mouse', modifiers: { control: true } }));
    expect(drag.claimed('s0')).toBe(false);
    expect(f.claim).not.toHaveBeenCalled();

    // Touch pointer in auto mode still requires 350ms hold and cancels on >6pt swipe.
    drag.start('s0', mouseTouch(24, 20, 1, { pointerType: 'touch' }));
    drag.move('s0', mouseTouch(34, 20, 1, { pointerType: 'touch' }));
    await vi.advanceTimersByTimeAsync(400);
    expect(drag.claimed('s0')).toBe(false);

    drag.start('s0', mouseTouch(24, 20, 1, { pointerType: 'touch' }));
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    expect(drag.claimed('s0')).toBe(true);
    drag.dispose();
  });

  it('supports partial virtualized geometry and lazily measures newly mounted rows while scrolling', async () => {
    const f = fixture(5);
    // Simulate virtualized List: s3 and s4 are off-screen when drag begins.
    const s3Measure = f.geometry.get('s3')!;
    const s4Measure = f.geometry.get('s4')!;
    f.geometry.delete('s3');
    f.geometry.delete('s4');

    const drag = createProjectsSessionDrag({
      ...f.options,
      activation: 'auto',
      allowPartialGeometry: true,
    });
    drag.start('s0', mouseTouch(24, 20, 1, { pointerType: 'mouse' }));
    drag.move('s0', mouseTouch(34, 20, 1, { pointerType: 'mouse' }));
    await settle();
    expect(drag.claimed('s0')).toBe(true);
    expect(f.last()?.id).toBe('s0');

    // Scroll down 120pt and mount s3 with its scrolled screen coordinate.
    f.offset(120);
    const s3Frame = f.frames[3]!;
    f.geometry.set('s3', {
      measure: vi.fn(async () => ({
        pagePosition: { x: 12, y: s3Frame.y - 120 },
        bounds: { size: { width: 300, height: s3Frame.height } },
      })),
    });
    drag.move('s0', mouseTouch(s3Frame.y - 120 + s3Frame.height / 2, 20, 1, { pointerType: 'mouse' }));
    await settle();
    expect(f.last()?.over).toBe('s3');
    drag.finish('s0', mouseTouch(s3Frame.y - 120 + s3Frame.height / 2, 20, 0, { pointerType: 'mouse' }));
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('s0', 's3', ['s0', 's1', 's2', 's3', 's4']);
    // Unused reference kept only to satisfy lint.
    expect(s3Measure).toBeDefined();
    expect(s4Measure).toBeDefined();
    drag.dispose();
  });

  it('omits sibling shifts when computeShifts is false (e.g. project headers with nested sessions)', async () => {
    const f = fixture(3);
    const drag = createProjectsSessionDrag({
      ...f.options,
      activation: 'auto',
      computeShifts: false,
    });
    drag.start('s0', mouseTouch(24, 20, 1, { pointerType: 'mouse' }));
    drag.move('s0', mouseTouch(104, 20, 1, { pointerType: 'mouse' }));
    await settle();
    drag.move('s0', mouseTouch(108, 20, 1, { pointerType: 'mouse' }));
    expect(f.last()?.over).toBe('s1');
    expect(f.last()?.shifts.size).toBe(0);
    drag.finish('s0', mouseTouch(108, 20, 0, { pointerType: 'mouse' }));
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('s0', 's1', ['s0', 's1', 's2']);
    drag.dispose();
  });

  it('tracks moved(id) cleanly and activates mouse pointers at 8pt even in default hold mode (iPad/desktop mouse on shared lists)', async () => {
    const f = fixture(3);
    const drag = createProjectsSessionDrag(f.options);

    // Touch hold without movement: claimed=true, moved=false (allows stationary long-press menu coexistence).
    drag.start('s0', mouseTouch(24, 20, 1, { pointerType: 'touch' }));
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    expect(drag.claimed('s0')).toBe(true);
    expect(drag.moved('s0')).toBe(false);
    drag.move('s0', mouseTouch(40, 20, 1, { pointerType: 'touch' }));
    expect(drag.moved('s0')).toBe(true);
    drag.cancel();

    // Mouse pointer in default hold mode still activates immediately on 8pt drag.
    drag.start('s0', mouseTouch(24, 20, 1, { pointerType: 'mouse' }));
    drag.move('s0', mouseTouch(33, 20, 1, { pointerType: 'mouse' }));
    expect(drag.claimed('s0')).toBe(true);
    expect(drag.moved('s0')).toBe(true);
    drag.dispose();
  });

  it('ignores parked spare virtualized list cells (-1e6) before/after anchor and admits them once re-placed on scroll', async () => {
    const f = fixture(5);
    let s0Parked = true;
    let s4Parked = true;
    const s0Measure = vi.fn(async () => ({
      pagePosition: { x: 12, y: s0Parked ? -1_000_000 : f.frames[0]!.y },
      bounds: { size: { width: 300, height: f.frames[0]!.height } },
    }));
    const s4Measure = vi.fn(async () => ({
      pagePosition: { x: 12, y: s4Parked ? -1_000_000 : f.frames[4]!.y - 120 },
      bounds: { size: { width: 300, height: f.frames[4]!.height } },
    }));
    f.geometry.set('s0', { measure: s0Measure });
    f.geometry.set('s4', { measure: s4Measure });

    const drag = createProjectsSessionDrag({
      ...f.options,
      activation: 'auto',
      distancePx: 8,
      allowPartialGeometry: true,
    });

    const s1Center = f.frames[1]!.y + f.frames[1]!.height / 2;
    const s3Center = f.frames[3]!.y + f.frames[3]!.height / 2;
    drag.start('s1', mouseTouch(s1Center, 20, 1, { pointerType: 'mouse' }));
    drag.move('s1', mouseTouch(s1Center + 10, 20, 1, { pointerType: 'mouse' }));
    await settle();
    expect(drag.claimed('s1')).toBe(true);
    expect(f.last()?.id).toBe('s1');
    expect(s0Measure).toHaveBeenCalledTimes(1);
    expect(s4Measure).toHaveBeenCalledTimes(1);

    // Moving without scrolling must not repeatedly re-measure parked spare cells.
    drag.move('s1', mouseTouch(s3Center, 20, 1, { pointerType: 'mouse' }));
    drag.move('s1', mouseTouch(s3Center + 2, 20, 1, { pointerType: 'mouse' }));
    await settle();
    expect(s0Measure).toHaveBeenCalledTimes(1);
    expect(s4Measure).toHaveBeenCalledTimes(1);
    expect(f.last()?.over).toBe('s3');

    // Once scrolled and the previously parked s4 cell is placed in view, lazy measurement admits it.
    s4Parked = false;
    f.offset(120);
    const s4ScreenCenter = f.frames[4]!.y - 120 + f.frames[4]!.height / 2;
    drag.move('s1', mouseTouch(s4ScreenCenter, 20, 1, { pointerType: 'mouse' }));
    await settle();
    expect(s4Measure).toHaveBeenCalledTimes(2);
    expect(f.last()?.over).toBe('s4');

    drag.finish('s1', mouseTouch(s4ScreenCenter, 20, 0, { pointerType: 'mouse' }));
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('s1', 's4', ['s0', 's1', 's2', 's3', 's4']);
    expect(s0Parked).toBe(true);
    drag.dispose();
  });

  it('skips stale overlapping virtualized cells without losing already-verified frames', async () => {
    const f = fixture(4);
    // Simulate a stale left-behind cell s3 overlapping s2 during activation.
    f.geometry.set('s3', {
      measure: vi.fn(async () => ({
        pagePosition: { x: 12, y: f.frames[2]!.y + 10 },
        bounds: { size: { width: 300, height: f.frames[3]!.height } },
      })),
    });

    const drag = createProjectsSessionDrag({
      ...f.options,
      activation: 'auto',
      distancePx: 8,
      allowPartialGeometry: true,
    });
    const s0Center = f.frames[0]!.y + f.frames[0]!.height / 2;
    const s2Center = f.frames[2]!.y + f.frames[2]!.height / 2;
    drag.start('s0', mouseTouch(s0Center, 20, 1, { pointerType: 'mouse' }));
    drag.move('s0', mouseTouch(s0Center + 10, 20, 1, { pointerType: 'mouse' }));
    await settle();
    expect(drag.claimed('s0')).toBe(true);
    drag.move('s0', mouseTouch(s2Center, 20, 1, { pointerType: 'mouse' }));
    expect(f.last()?.over).toBe('s2');
    drag.finish('s0', mouseTouch(s2Center, 20, 0, { pointerType: 'mouse' }));
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('s0', 's2', ['s0', 's1', 's2', 's3']);
    drag.dispose();
  });
});
