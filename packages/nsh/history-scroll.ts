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
  /** Whether a gesture's page is still loading while the older edge is in view. */
  onLoadingVisible?: (visible: boolean) => void;
};

const RETRY_COOLDOWN_MS = 1_500;
/** Physical offset from the oldest end within which the reader is at the older edge. */
const OLDER_EDGE_THRESHOLD = 24;
const CLAMPED_PULL_THRESHOLD = 12;
const LATEST_EDGE_THRESHOLD = 8;

/** Pagination intent for the forward List's physical top and bottom. */
export function createNativeHistoryScroll(source: HistoryScrollSource, now = Date.now) {
  let budget = false, upward = false, previousY = 0, dragStartY = 0;
  let touch: { x: number; y: number; used: boolean } | undefined;
  let touching = false, scrolling = false;
  let rest: { promise: Promise<void>; resolve: () => void } | undefined;
  let gesture = 0, scope = 0, retryAfter = 0, interactions = 0;
  let requested = false, atEdge = false, shown = false;
  let hasFrame = false, clamped = false, pulledWhileLoading = false;
  let atLatestEdge = false, scrolledAway = false, returnedToLatest = false;
  const canLoad = () => source.current() && !requested && !source.loading() && source.more() && (!source.error() || now() >= retryAfter);
  function publish() {
    const next = requested && atEdge;
    if (next === shown) return;
    shown = next;
    source.onLoadingVisible?.(next);
  }
  function load() {
    budget = false;
    if (touch) touch.used = true;
    const started = scope;
    requested = true; publish();
    const settled = () => { if (started === scope) { requested = false; publish(); } };
    // A new gesture can retry a failed page after the Web cooldown. Leaving
    // the finger down, or committing a page, never grants a second request.
    void source.loadOlder(!source.error()).then(() => {
      if (started === scope && source.current() && source.error()) retryAfter = now() + RETRY_COOLDOWN_MS;
    }).then(settled, settled);
  }
  function older() {
    if (budget && upward && atEdge && (!clamped || dragStartY - previousY >= CLAMPED_PULL_THRESHOLD) && !touch?.used && canLoad()) load();
  }
  function latest() {
    if (!returnedToLatest || !source.current() || source.loading()) return;
    scrolledAway = false;
    returnedToLatest = false;
    void source.loadLatest();
  }
  function resetDrag() { budget = false; upward = false; }
  function cancelTouch() { touch = undefined; gesture++; }
  function settle() {
    if (touching || scrolling || !rest) return;
    const pending = rest; rest = undefined; pending.resolve();
  }
  function reset() { resetDrag(); cancelTouch(); scope++; touching = false; scrolling = false; requested = false; atEdge = false; hasFrame = false; clamped = false; pulledWhileLoading = false; atLatestEdge = false; scrolledAway = false; returnedToLatest = false; publish(); settle(); }
  return {
    reset,
    /** Changes on every touch or drag of the transcript. */
    interaction: () => interactions,
    idle: () => !touching && !scrolling,
    atRequestedOlderEdge: () => atEdge && (requested || pulledWhileLoading && source.loading()),
    waitForRest() {
      if (!touching && !scrolling) return undefined;
      if (!rest) {
        let resolve!: () => void;
        const promise = new Promise<void>(done => { resolve = done; });
        rest = { promise, resolve };
      }
      return rest.promise;
    },
    onTouchStart(event: Touch) {
      interactions++;
      cancelTouch();
      pulledWhileLoading = false;
      touching = event.touches.length > 0;
      if (event.touches.length === 1 && canLoad()) touch = { x: event.pageX, y: event.pageY, used: false };
    },
    onTouchEnd(event: Touch) {
      touching = event.touches.length > 0;
      settle();
      const captured = touch, started = gesture;
      if (!source.atOlderEdge || !captured || captured.used || touching || !canLoad() || hasFrame && !atEdge) { cancelTouch(); return; }
      const dy = event.pageY - captured.y, dx = event.pageX - captured.x;
      if (dy < CLAMPED_PULL_THRESHOLD || dy <= Math.abs(dx)) { cancelTouch(); return; }
      // A clamped edge may emit no offset or only a rubber-band offset.
      // Verify against the live viewport when scrolling did not spend the gesture.
      void source.atOlderEdge().then(visible => {
        if (started !== gesture || touch !== captured) return;
        if (visible && (!hasFrame || atEdge) && !captured.used && canLoad()) { atEdge = true; load(); }
        cancelTouch();
      }, () => { if (started === gesture) cancelTouch(); });
    },
    onTouchCancel() { cancelTouch(); touching = false; settle(); },
    onScrollDragStart(event: Offset) {
      interactions++;
      scrolling = true;
      pulledWhileLoading = false;
      resetDrag(); dragStartY = previousY = event.offset.y;
      if (hasFrame && !clamped && !atLatestEdge) scrolledAway = true;
      budget = !touch?.used && canLoad();
    },
    onScroll(event: ScrollFrame) {
      if (!source.current()) { reset(); return; }
      const towardsLatest = event.offset.y > previousY;
      const towardsOlder = event.offset.y < previousY;
      if (event.offset.y !== previousY) {
        upward = towardsOlder;
      }
      previousY = event.offset.y;
      hasFrame = event.size.height > 0;
      atEdge = hasFrame && event.offset.y <= OLDER_EDGE_THRESHOLD;
      const bottom = event.contentSize.height - event.size.height;
      clamped = hasFrame && bottom <= 1;
      atLatestEdge = hasFrame && !clamped && bottom - previousY <= LATEST_EDGE_THRESHOLD;
      if (scrolling && towardsOlder && hasFrame && !clamped && !atLatestEdge) scrolledAway = true;
      returnedToLatest = atLatestEdge && scrolledAway && (towardsLatest || returnedToLatest);
      if (!atEdge || !source.loading()) pulledWhileLoading = false;
      else if (clamped && scrolling && upward && dragStartY - previousY >= CLAMPED_PULL_THRESHOLD) pulledWhileLoading = true;
      older();
      publish();
    },
    onScrollEnd() {
      resetDrag(); scrolling = false; settle();
      // NSH may emit LoadMore only once at a given row count, including on mount.
      latest();
    },
    onLoadMore: latest,
    onLoadMoreAtStart: older,
  };
}
