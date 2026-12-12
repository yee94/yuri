# Native image preview

`native-image-preview.tsx` owns the shared fullscreen image viewer and the fixed-frame
thumbnail used by Chat, the new-session attachment list and Markdown images. It never reads a
resource, never holds a lease and never builds a credential URL: the caller's owner does that and
hands over an already-authorized source or a renderer slot.

## API

### `NativeContentImage`

```ts
NativeContentImage({
  src,                 // authorized URL, or the caller's identity sentinel while a lease loads
  fullSrc?,            // authorized full-resolution URL, when the caller already has one
  label?, active?, current?,
  width?, height?,     // metadata pixels (resources.read); intrinsic aspect, not the card frame
  frameWidth?, maxFrameWidth?, frameHeight?, compact?, thumbnailPosition?, frameClass?,
  renderImage?,        // fullscreen => JSX.Element; draws the bitmap itself
  intrinsicSize?,      // { width, height } when not passed as width/height
  identity?,            // caller source identity (lease generation, attachment id)
  gallery?, galleryIndex?, radius?, testID?, onOpenChange?, onClosed?, retirementOwner?,
})
```

- **Fixed frame.** The card measures `frameWidth`/`frameHeight` (compact: 64×64; otherwise
  240×160pt) once. When `thumbnailPosition: 'left'` fits a known aspect ratio, `maxFrameWidth`
  (defaulting to `frameWidth`) bounds wide fitted images while keeping unfitted/loading/failed
  cards at `min(frameWidth, maxFrameWidth)` instead of stretching to the full window width. `width`/`height` are the metadata pixels used for the intrinsic aspect and
  the fullscreen fit — metadata arriving late never changes the card frame. The root also sets
  `maxWidth: '100%'` so a narrow message/composer column clips instead of overflowing. A message
  thumbnail draws `contain` inside the 160pt frame; only the compact square crops with `cover`.
  Message bitmaps use `thumbnailPosition: 'left'` to match the Web image frame, including the
  measured transition origin. Mermaid uses the same preview with a theme-matched diagram frame.
- **Renderer slot.** When `renderImage` exists the card draws _only_ that slot; it never mounts an
  `Image` for `src`. This is what lets attachment-card hand over
  `renderImage(true) => <ResourceRasterImage …/>` / `<ResourceSVGImage …/>` for the original
  lease while `src` stays an opaque `resource:<lease>` identity that must not be fetched.
- **Loading/failure.** `src === ''` (lease still loading) and `renderImage === undefined` render
  the neutral frame and keep the card disabled. Transcript images skip the pending glyph. For
  leased raster images the fullscreen view keeps the verified thumbnail visible until the
  original reports successful decode. Retry/loading copy stays with the caller's owner.
- **Source identity.** The card snapshots `identity` + gallery index + the item's `src`/`fullSrc`.
  A different snapshot while the viewer is open (a reused `List` cell, a replaced file, the
  owner's `src=''` → next-lease sequence) closes the old viewer immediately: no return animation,
  no page swap to the new bitmap. `width`/`height` are metadata, not identity, so a late size for
  the same source never closes anything. A change also cancels a measurement that has not
  presented yet, so a delayed open can never apply to the new source.
- **Close notification.** The card reports a close once per presentation. UIKit can finish
  removing the dialog before the JS open-state callback arrives, so the dismissal completion
  also reports the close when needed.
- **Opening.** A press measures the card (`ViewRef.measure`) and opens the viewer with the
  _visible bitmap_ rect as the transition origin: for a message frame it is the letterboxed
  picture inside the 160pt `contain` box (`nativeImagePreviewSourceRect`); for compact `cover` it
  is the cropped frame; with no intrinsic size (or a direct `Image` before `onLoad`) it is
  `null` and the viewer fades instead of warping. Measurement and the open are fenced by
  `active`/`current`, and a close invalidates a measurement that has not presented yet.

### `NativeImagePreview`

```ts
NativeImagePreview({
  open, items, index?, sourceFrame?, measureSource?,
  active?, current?, identity?, onOpenChange, onIndexChange?, onClosed?, testID?,
})
```

- `items: { src, fullSrc?, label?, intrinsicSize?, renderImage? }[]`. An empty list reports
  `onOpenChange(false)` instead of leaving a dead dialog.
- On Android the dialog draws behind the status bar so the preview and the conversation share the
  same window origin for thumbnail transitions. The close and zoom controls stay in the safe area.
- `sourceFrame` is the thumbnail's page frame when it was pressed; `measureSource(index)` is
  called when closing so the return animation lands on the _live_ source.
- `active === false` (page backgrounded, surface inactive) and `current() === false` close
  immediately, without animating, at every async boundary.
- `identity` is the presented source snapshot. A changed value closes at once (compared by value,
  so a re-render that only carries new metadata keeps the viewer open).
- `open` is controlled. A user close (tap, button, back/Escape, pull) runs the return animation
  first and then calls `onOpenChange(false)`; a programmatic `open=false` takes the same path.

## Gestures and animation

- **Desktop backdrop.** On macOS and Windows, clicks outside the fitted, zoomed and panned
  image dismiss the viewer. Lazy gallery slides report their resource or decoded dimensions
  to the viewer, keyed by `saveKey` when `src` is empty, so letterboxing stays clickable.
- **Opening.** The fitted image frame is interpolated from the measured thumbnail rect (cover
  scale + center delta) to the fit, with the backdrop fading in (`260ms`, cubic-out). The current
  page is its own clip: a per-axis clip scale (`cropX` / `cropY`) and the inverse picture scale
  start on a cropped thumbnail's exact visible area (for example the 96pt square of a 3:2 photo) and
  open to the whole picture. No live source frame → fade in (`160ms`). `reduceMotion()` jumps to the end.
- **Zoom and pan.** The native touch surface uses WebView's `imageViewerTransform.ts` for
  pinch, double-tap around the touch point, and two-axis pan bounded by the actual fitted bitmap.
  Double-tap toggles between fitted and 2× within the shared 280ms tap window. Pinch is capped at 5×.
- **Pull to dismiss.** A drag pans the zoomed bitmap to its edge first. Further downward movement
  shrinks and translates the picture and fades the backdrop. The shared WebView distance and
  velocity thresholds decide whether release returns to the prior position or closes to the thumbnail.
- **Return.** The close re-measures the same visible-rect source through `measureSource`; the
  native animation moves and shrinks the current bitmap and crops its clip to that area for
  `240ms`, so it lands on the thumbnail's crop; the last `60ms` only blend in the thumbnail's rounded
  corners. Neighbor pages are hidden during a dismiss drag and the return. A native original
  (`renderImage`, e.g. the lease `ResourceRasterImage`) is not clipped by that frame, so during the
  opening and return transitions the current page draws the item's verified thumbnail (`src`)
  instead; the thumbnail stays decoded beneath the original, so the swap does not flash. The native Dialog stays presented until the animation
  finishes and retains its end frame through dismissal. A `null` frame (row unmounted, recycled,
  gallery replaced, unknown aspect) or reduced motion fades both bitmap and backdrop for `160ms`.
  Source measurement and animation completion are guarded by an epoch.
- **Multi-image.** The same touch surface transfers horizontal edge overflow to the gallery.
  Each message registers its visible image cards in transcript order. Paging wraps, resets zoom
  for the destination, and retains at most the current and adjacent pages. Closing measures the
  current page's thumbnail when it is still available.

## Data lifecycle

| Event | Result |
| --- | --- |
| `active` false / `current()` false at press or open | No viewer is opened. |
| `active` false / `current()` false while open or closing | Immediate close, `onOpenChange(false)`. |
| `items` becomes empty | Immediate close, `onOpenChange(false)`. |
| `items` shrinks below the index | Index clamps to the last item. |
| Thumbnail unmounted while open | Viewer unmounts with its card; its pending callbacks are invalidated by the epoch. |
| `src`/`fullSrc`/gallery index/`identity` changes while open | Immediate close, `onOpenChange(false)`; the new source is never shown in the old dialog. |
| `width`/`height` (metadata) change for the same source | Ignored: the open viewer and the card frame stay as they are. |
| Source frame gone / no intrinsic size at close | Fade out instead of a return to a stale or guessed frame. |
| Owner retires while the viewer is opening | The pending measurement is cancelled; if the dialog was already dispatched, `close()` waits for its proven dismissal. |
| Renderer image fails | Error copy in the viewer; controls and close keep working. |

### Retirement completion

`NativeContentImage` takes `retirementOwner({ close })`. `close()` returns a promise that settles
only when the presentation is provably gone:

- `viewer()` false **and** no measurement in flight: resolves at once (nothing was requested;
  `close()` also invalidates any pending measurement so it cannot present later).
- Otherwise it flips the viewer to closed. The promise resolves from `Dialog.onClose` for
  user dismissals, or — because NSH does not call `onClose` when the app removes a dialog itself
  (verified on headless and UIKit probes) — from the dialog content view leaving the native
  tree (`ViewRef.measure()` becomes `null`, polled a frame at a time). No fixed timeout stands in
  for the completion; a dialog that somehow stayed in the tree would keep the promise pending.
- A preview mounted already closed (the close won the first frame) proves the same condition and
  reports `onClosed`, so the owner cannot pop and then see a late fullscreen.

`onClosed` on the card mirrors that completion. A captured renderer lease must therefore stay
alive until `close()` resolves; `active === false` makes the next poll path immediate.

`src`/`fullSrc` must already be authorized (or the identity sentinel described above). Nothing in
this module logs or stores a URL, lease, path or credential, and it never calls
`resources.read`/`resources.present`.

## Verification

Run from the repository root.

```sh
cd packages/nsh && node scripts/nsh.mjs check .
cd packages/nsh && node scripts/nsh.mjs build App.tsx --release --out .nsh/bundle
bunx --package vitest@4.1.11 vitest run --config packages/nsh/vitest.config.ts \
  packages/nsh/native-image-preview-model.test.ts packages/nsh/native-image-preview-native.test.ts
# Real UIKit scroll-view pull/paging (booted simulator required):
NSH_IMAGE_PREVIEW_IOS=1 bunx --package vitest@4.1.11 vitest run --config packages/nsh/vitest.config.ts \
  packages/nsh/native-image-preview-native.test.ts
# Android window coverage, swipe dismissal and system Back (emulator or device):
NSH_IMAGE_PREVIEW_ANDROID_DEVICE=emulator-5554 bunx --package vitest@4.1.11 vitest run --config packages/nsh/vitest.config.ts \
  packages/nsh/native-image-preview-native.test.ts -t 'Android:'
```

Verified here:

- `nsh check .` passes for the whole package; `nsh build App.tsx --release` succeeds.
- `native-image-preview-model.test.ts`: 7/7 — fit, source transition, letterboxed/cover source
  rect, dismiss follow/threshold, double-tap toggle, index/paging clamps, return-animation
  decision.
- `native-image-preview-native.test.ts` headless: 5/5 (1 iOS case skipped) — opens the caller's
  slot from the fixed thumbnail with an identity `src` and zero fetches, double tap → `200%` →
  `100%`, reset control, pager → `2 / 2`, close button, single-tap close after the click window,
  `active` fence, empty gallery, source-gone fade close, owning row unmount, a 160pt frame that
  stays 160pt when metadata arrives late, a retirement that resolves `close()` and reports
  `onClosed` once, an open viewer that survives late metadata for the same source, and a
  `src=''` → next-lease replacement that closes the old viewer within a frame (`swap-close`
  < 150ms; a return animation would take 240ms) without ever drawing the new source fullscreen.
  - Headless `app.drag` does **not** produce `pullValue` (probed with a plain zoomable `Scroll`:
    pull stays `0`), so dismissal is not asserted headless.
- `--target ios` on the booted iPhone 17 Pro Max simulator with `NSH_IMAGE_PREVIEW_IOS=1`: 6/6 —
  the same cases plus `drag(0, 260)` on the image dismissing the viewer, gallery paging, close and
  the retirement completion on UIKit.
- `--target android` on an API 35 emulator: the preview now covers the full 390×844pt window
  (previously 390×820pt). A short pull settles, a full pull dismisses, and system Back dismisses
  after reopening. A recording of the message attachment fixture shows the 200% image shrinking
  to its original thumbnail when closed.
- The automatic simulator run cannot produce a double click: two `app.press` steps there are
  ~644ms apart and both report `clickCount 1`, so double-tap zoom is verified headless only.
- `node scripts/build-ios.mjs` builds the full arm64 simulator app after this change; it was
  installed and launched on the booted iPhone 17 Pro Max (`com.yee94.yuri.nsh`, welcome screen).
  The app has no Host connection in that state, so the real transcript → image → shared viewer
  click path is the parent session's `message-media-native.test.ts`, not this fixture.

Not verified (accurate边界):

- Physical iOS/Android devices: rubber-band damping, pinch magnification, edge hand-off between
  a zoomed page and the pager, and Android's pull implementation.
- Opening/returning frame-by-frame visual parity with the Web crop animation (geometry is unit
  tested, and Android's return was checked against the native thumbnail).
- Desktop wheel zoom (not implemented; the Web viewer has it), keyboard shortcuts, VoiceOver /
  TalkBack order, and iOS `statusBar` styling (the capability is not granted).
- Memory/scroll cost for very large galleries (all pages are mounted by design).
- No end-to-end run from a real connected Host message: the launched app sits on its connect
  screen; the fixture and the parent's message-media test are the evidence for that path.
- The dialog dismissal proof observes the content view leaving the tree (`measure() === null`),
  not a private `UIViewController.dismiss(completion:)`; it is the strongest completion NSH 0.4
  exposes for a dialog the app removes itself (`Dialog.onClose` fires only for user dismissals,
   verified on headless and UIKit).

## Message integration and centering

`message-media-native.test.ts` has also run with `NSH_MESSAGE_MEDIA_TARGET=ios`:
the production transcript paints the skill/citation, opens a file action, fills a slim image
once, opens/closes the shared fullscreen viewer and reopens after authority renewal. Its
four-quadrant PNG is local synthetic data; message and fullscreen screenshots provide visible
bitmap evidence rather than a transparent pixel. This still does not exercise a real Host.

The same UIKit fixture now opens a Bot transcript. Its percent-encoded Markdown path reaches
the synthetic Host as the decoded absolute path under the renewed authority. The screenshot
shows the returned bitmap left-aligned and a Chinese Mermaid flowchart in dark mode. The
flowchart opens in the shared native viewer, and an invalid fence keeps its copyable source.

That screenshot exposed a top-aligned bitmap despite `centerContent`. The zoomable Scroll now
contains a viewport-sized centering View; the image uses its contained dimensions within it.
Double-tap coordinates add the contained frame origin before `zoomTo`, keeping the tapped
point in the scroll content coordinate system. Centering adds one View per mounted page and
does not add a scroll writer, timer or image decode.

After this correction, the message UIKit integration plus the preview model/headless/UIKit
suite passed 14 tests. The fullscreen screenshot shows the four-quadrant image centered with
equal top/bottom letterboxing. The separate final chip/raster/message focused run passed
14 tests; the earlier broad affected-surface run passed 194 tests with one UIKit-only skip.
No connected Android device was available, so Android gestures and IME remain unverified.

The saved 1320×2868 fullscreen screenshot was also decoded with CoreGraphics: the colored
bitmap occupies rows 994–1873, with vertical center error 0px. Final Android APK and iOS
arm64 simulator builds include the centering and UIKit input-overlay corrections; the final
iOS build log contains no warnings. `nsh:check` passed. Repository dead-code analysis ran and
was inspected: standalone fixtures and some public preview types/exports remain reported,
alongside pre-existing repository findings; this is not a zero-finding claim.
