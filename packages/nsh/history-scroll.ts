type Offset = { offset: { x: number; y: number } };
type ScrollFrame = Offset & { size: { width: number; height: number }; contentSize: { width: number; height: number } };
type Touch = { pageX: number; pageY: number; touches: ReadonlyArray<unknown> };
type HistoryScrollSource = {
  current: () => boolean;
  loading: () => boolean;
  more: () => boolean;
  error: () => string;
  loadOlder: (automatic: boolean) => Promise<void>;
  loadLatest: () => Promise<void>;
  atOlderEdge?: () => Promise<boolean>;
};

const RETRY_COOLDOWN_MS = 1_500;

/** Pagination intent only. NSH's inverted List remains the sole scroll writer. */
export function createNativeHistoryScroll(source: HistoryScrollSource, now = Date.now) {
  let budget = false, upward = false, nearOlder = false, previousY = 0;
  let touch: { x: number; y: number; moved: boolean; used: boolean } | undefined;
  let gesture = 0, scope = 0, retryAfter = 0;
  const canLoad = () => source.current() && !source.loading() && source.more() && (!source.error() || now() >= retryAfter);
  function load() {
    budget = false;
    if (touch) touch.used = true;
    const started = scope;
    // A new gesture can retry a failed page after the Web cooldown. Leaving
    // the finger down, or committing a page, never grants a second request.
    void source.loadOlder(!source.error()).then(() => {
      if (started === scope && source.current() && source.error()) retryAfter = now() + RETRY_COOLDOWN_MS;
    });
  }
  function older() { if (budget && upward && nearOlder && !touch?.used && canLoad()) load(); }
  function resetDrag() { budget = false; upward = false; nearOlder = false; }
  function cancelTouch() { touch = undefined; gesture++; }
  function reset() { resetDrag(); cancelTouch(); scope++; }
  return {
    reset,
    onTouchStart(event: Touch) {
      cancelTouch();
      if (event.touches.length === 1 && canLoad()) touch = { x: event.pageX, y: event.pageY, moved: false, used: false };
    },
    onTouchEnd(event: Touch) {
      const captured = touch, started = gesture;
      if (!source.atOlderEdge || !captured || captured.used || captured.moved || event.touches.length || !canLoad()) { cancelTouch(); return; }
      const dy = event.pageY - captured.y, dx = event.pageX - captured.x;
      if (dy < 12 || dy <= Math.abs(dx)) { cancelTouch(); return; }
      // At a clamped edge the List can receive an older-directed pull without
      // emitting a scroll offset. Verify that edge against the live viewport.
      void source.atOlderEdge().then(visible => {
        if (started !== gesture || touch !== captured) return;
        if (visible && !captured.moved && !captured.used && canLoad()) load();
        cancelTouch();
      }, () => { if (started === gesture) cancelTouch(); });
    },
    onTouchCancel: cancelTouch,
    onScrollDragStart(event: Offset) {
      resetDrag(); previousY = event.offset.y;
      budget = !touch?.used && canLoad();
    },
    onScroll(event: ScrollFrame) {
      if (!source.current()) { reset(); return; }
      // Inversion lays rows bottom-up, but the physical content offset is top-down.
      if (event.offset.y !== previousY) {
        upward = event.offset.y < previousY;
        if (budget && touch) touch.moved = true;
      }
      previousY = event.offset.y;
      nearOlder = event.size.height > 0 && event.offset.y <= Math.max(1200, event.size.height * 1.5);
      older();
    },
    onScrollEnd: resetDrag,
    onLoadMore() { older(); },
    // Installing this listener opts NSH into keyed reading anchors away from latest.
    onLoadMoreAtStart() { if (source.current() && !source.loading()) void source.loadLatest(); },
  };
}
