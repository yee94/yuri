import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nshRevision, nshVersion as version } from './nsh-toolchain.mjs';

const [command, ...args] = process.argv.slice(2);
const recipeOnly = ['--source-hash', '--verify-source'].includes(command);
const platform = recipeOnly ? (args[0] ?? 'android') : command;
if (!['ios', 'android'].includes(platform) || (recipeOnly ? args.length > 1
  : args.length && !(platform === 'android' && args.length === 1 && args[0] === 'arm64-v8a'))) {
  throw new Error('Usage: node build-ota-sdk.mjs ios | android [arm64-v8a] | --source-hash [ios|android] | --verify-source [ios|android]');
}
const output = fileURLToPath(new URL('../.nsh/', import.meta.url));
const archiveHash = '22a43f32f5fac5b3c96f397f5e32047b8d1344b47e557d6a038e87c9a9dd3d7f';
const patches = [];

// Upstream's packaged launchers already own verification, trial and rollback.
// Use the same entry points for the embedded shells and expose the existing channel selector to package checks.
function edit(file, before, after) {
  patches.push({ file, before, after });
}

edit('crates/nsh-core/src/runtime/updater.rs', 'struct PackageCheckOptions {', 'struct PackageCheckOptions {\n    /// A signed manifest channel declared by the installed app.\n    pub(crate) channel: Option<String>,');
edit('crates/nsh-core/src/runtime/updater.rs', 'Later::new(native::check_package(sys, options.locale, options.url))', 'Later::new(native::check_package_channel(sys, options.locale, options.url, options.channel))');
edit('crates/nsh-core/src/runtime/updater.rs', `    pub(super) async fn check_package(
        sys: System,
        locale: Option<String>,
        url: Option<String>,
    ) -> Result<Option<PackageUpdate>, JsError> {`, `    #[cfg(test)]
    pub(super) async fn check_package(sys: System, locale: Option<String>, url: Option<String>) -> Result<Option<PackageUpdate>, JsError> {
        check_package_channel(sys, locale, url, None).await
    }

    pub(super) async fn check_package_channel(
        sys: System,
        locale: Option<String>,
        url: Option<String>,
        channel: Option<String>,
    ) -> Result<Option<PackageUpdate>, JsError> {`);
edit('crates/nsh-core/src/runtime/updater.rs', 'let config = Config::parse(&bytes).map_err(|e| e.to_string())?;\n            if config.package_roots()', 'let config = Config::parse(&bytes).map_err(|e| e.to_string())?;\n            let config = match channel {\n                Some(name) => config.channel(&name).map_err(|e| e.to_string())?,\n                None => config,\n            };\n            if config.package_roots()');
edit('crates/nsh-core/src/runtime/updater.rs', `    pub(super) async fn check_package(
        sys: System,
        _: Option<String>,
        _: Option<String>,
    ) -> Result<Option<PackageUpdate>, JsError> {`, `    #[cfg(test)]
    pub(super) async fn check_package(sys: System, locale: Option<String>, url: Option<String>) -> Result<Option<PackageUpdate>, JsError> {
        check_package_channel(sys, locale, url, None).await
    }

    pub(super) async fn check_package_channel(
        sys: System,
        _: Option<String>,
        _: Option<String>,
        _: Option<String>,
    ) -> Result<Option<PackageUpdate>, JsError> {`);

edit('crates/nsh-core/src/core/list.rs', `        if threshold != self.follow_end {
            self.follow_end = threshold;
            if !self.bottom() && !self.inverted {
                self.anchored_end = f32::NAN;
            }
            self.dirty = true;
        }`, `        if threshold != self.follow_end {
            let enabling = self.follow_end.is_none() && threshold.is_some();
            self.follow_end = threshold;
            if enabling && !self.inverted && self.viewport > 0.0 {
                self.anchored_end = self.own_end();
            } else if !self.bottom() && !self.inverted {
                self.anchored_end = f32::NAN;
            }
            self.dirty = true;
        }`);
edit('crates/nsh-core/src/core/list.rs', `            if bottom && !self.anchored_end.is_nan() && self.last_row_being_measured() {
                // One scroll, to where the row really ends: scrolling by
                // its estimate first would overshoot and be clamped back.
                self.anchored_end += kept;
                return 0.0;
            }`, `            if !self.anchored_end.is_nan() && self.last_row_being_measured() {
                // One scroll, to where the row really ends: scrolling by
                // its estimate first would overshoot and be clamped back.
                self.anchored_end += kept;
                return 0.0;
            }`);
edit('crates/nsh-core/src/core/list.rs', `            let delta = end - self.offset;
            if self.follow_end_animated && self.follow_end.is_some() && !opening {`, `            let delta = end - self.offset;
            if !opening && delta <= 0.0 {
                return 0.0;
            }
            if self.follow_end_animated && self.follow_end.is_some() && !opening {`);

if (platform === 'android') {
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/NshView.java', `    /** The view's activity reported \`state\` (\`lifecycle()\`'s values). */
    private void activityState(Activity activity, int state) {
        if (activity != activity(getContext())) return;`, `    private java.util.function.BooleanSupplier hostPresentation;

    /** Keep the current JS operation while a system document picker covers this activity. UI thread. */
    public void setHostPresentation(java.util.function.BooleanSupplier presenting) {
        hostPresentation = presenting;
    }

    /** The view's activity reported \`state\` (\`lifecycle()\`'s values). */
    private void activityState(Activity activity, int state) {
        if (activity != activity(getContext())) return;`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/NshView.java',
    '        int next = WindowFocus.lifecycle(activityLifecycle, AppFocus.FOCUS.has());',
    `        int next = WindowFocus.lifecycle(activityLifecycle, AppFocus.FOCUS.has());
        if (next != 0 && lifecycle == 0 && hostPresentation != null && hostPresentation.getAsBoolean()) return;`);
  // Continuous corners force Box.drawInCorners() multi-pass corner clipping instead of hardware ViewOutlineProvider; disable on Android while keeping ByteBuffer reads intact.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', 'decor.continuous = continuous;', 'decor.continuous = false;');
  // Keep the record width stable. Carry native glass, interactive and clear flags above continuous corners.
  const androidJava = 'crates/nsh-platform-android/java/com/longbridge/nsh';
  for (const source of ['AndroidGlass.java', 'GlassMotion.java', 'GlassSlider.java', 'GlassMenuMorph.java', 'origin-os/VivoMaterial.java', 'origin-os/OriginHeader.java', 'origin-os/OriginSlider.java', 'origin-os/OriginMenuMorph.java', 'hyper-os/XiaomiMaterial.java', 'hyper-os/HyperHeader.java', 'hyper-os/HyperSlider.java', 'hyper-os/HyperMenuMorph.java']) {
    edit(`${androidJava}/${path.basename(source)}`, null, readFileSync(new URL(`../android-glass/${source}`, import.meta.url), 'utf8'));
  }
  edit('crates/nsh-platform-android/src/encode.rs', 'e.bool(radii.continuous);',
    'e.int(i32::from(radii.continuous) | (i32::from(s.glass_effect != nsh_core::GlassEffect::None) << 1) | (i32::from(s.glass_interactive) << 2) | (i32::from(s.glass_effect == nsh_core::GlassEffect::Clear) << 3) | (i32::from(s.glass_tint_color.is_some_and(|c| (c.0 & 0xff) == 0)) << 4));');
  edit('crates/nsh-platform-android/src/encode.rs', '    e.bool(p.sheet_scroll_handoff);', `    e.bool(p.sheet_scroll_handoff);
    match p.overlay_anchor {
        Some(anchor) => {
            e.bool(true);
            e.int(anchor.node.map_or(-1, |n| n as i32));
            e.float(anchor.bounds.origin.x.0);
            e.float(anchor.bounds.origin.y.0);
            e.float(anchor.bounds.size.width.0);
            e.float(anchor.bounds.size.height.0);
        }
        None => e.bool(false),
    }`);
  edit(`${androidJava}/Mounter.java`, 'boolean continuous = b.getInt() != 0;', 'int glassFlags = b.getInt(); boolean nativeGlass = (glassFlags & 2) != 0;');
  // Bypass NSH's generic blur and glass renderer. The provider owns the Android material.
  edit(`${androidJava}/Mounter.java`, 'decor.setBackdrop(v, fx, density);', `decor.setBlur(v, 0);
            if (nativeGlass || decor.androidGlass != null) AndroidGlass.update(v, decor, nativeGlass, background, glassFlags);`);
  edit(`${androidJava}/Mounter.java`, '        boolean sheetScrollHandoff = b.getInt() != 0;', `        boolean sheetScrollHandoff = b.getInt() != 0;
        boolean hasOverlayAnchor = b.getInt() != 0;
        int anchorNodeId = hasOverlayAnchor ? b.getInt() : -1;
        float anchorX = hasOverlayAnchor ? b.getFloat() * density : 0f;
        float anchorY = hasOverlayAnchor ? b.getFloat() * density : 0f;
        float anchorW = hasOverlayAnchor ? b.getFloat() * density : 0f;
        float anchorH = hasOverlayAnchor ? b.getFloat() * density : 0f;`);
  edit(`${androidJava}/Mounter.java`, '            box.sheetScrollHandoff = sheetScrollHandoff;', `            box.sheetScrollHandoff = sheetScrollHandoff;
            if (hasOverlayAnchor) box.setAnchor(anchorNodeId >= 0 ? views.get(anchorNodeId) : null, anchorX, anchorY, anchorW, anchorH);
            else box.clearAnchor();`);
  edit(`${androidJava}/Box.java`, '    final Decor decor = new Decor();', `    final Decor decor = new Decor();
    GlassMotion glassMotion;
    View anchorView;
    float anchorX, anchorY, anchorW, anchorH;
    boolean hasAnchor;

    void setAnchor(View view, float x, float y, float w, float h) {
        boolean becameReady = !hasAnchor && w > 0f && h > 0f;
        anchorView = view;
        anchorX = x;
        anchorY = y;
        anchorW = w;
        anchorH = h;
        hasAnchor = w > 0f && h > 0f;
        if (becameReady && decor.androidGlass != null) decor.androidGlass.onAnchorReady(this);
    }

    void clearAnchor() {
        anchorView = null;
        hasAnchor = false;
    }

    static void placeChild(View child, int l, int t, int r, int b) {
        Frame f = frame(child);
        f.left = l;
        f.top = t;
        f.right = r;
        f.bottom = b;
    }

    @Override public void setAlpha(float alpha) {
        super.setAlpha(alpha);
        if (decor.androidGlass != null) decor.androidGlass.onAlpha(this, alpha);
    }`);
  edit(`${androidJava}/Box.java`, `    @Override
    public void onWindowFocusChanged(boolean hasWindowFocus) {
        if (!hasWindowFocus) cancelCustomComposition();
        super.onWindowFocusChanged(hasWindowFocus);
    }`, `    @Override
    public void onWindowFocusChanged(boolean hasWindowFocus) {
        if (!hasWindowFocus) cancelCustomComposition();
        super.onWindowFocusChanged(hasWindowFocus);
        if (!hasWindowFocus && glassMotion != null) glassMotion.reset();
    }`);
  edit(`${androidJava}/Box.java`, `    @Override
    public void onVisibilityAggregated(boolean isVisible) {
        super.onVisibilityAggregated(isVisible);
        mounter.keyframeVisibility(id, isVisible);
    }`, `    @Override
    public void onVisibilityAggregated(boolean isVisible) {
        super.onVisibilityAggregated(isVisible);
        mounter.keyframeVisibility(id, isVisible);
        if (decor.androidGlass != null) decor.androidGlass.onVisibility(this, isVisible);
    }`);
  edit(`${androidJava}/Box.java`, '        boolean handled = dispatchTouch(e);', `        boolean handled = dispatchTouch(e);
        if (glassMotion != null && (handled || e.getActionMasked() != MotionEvent.ACTION_DOWN)) glassMotion.touch(e);`);
  edit(`${androidJava}/Decor.java`, '    Backdrop backdrop;', `    Backdrop backdrop;
    AndroidGlass androidGlass;`);
  edit(`${androidJava}/Decor.java`, '        drawGradients(canvas, b);',
    '        if (androidGlass == null || !androidGlass.hasHeaderBlur()) drawGradients(canvas, b);');
  edit(`${androidJava}/Decor.java`, '        if (!bordersAbove) drawBorders(canvas);',
    '        if (!bordersAbove && (androidGlass == null || !androidGlass.suppressesBorder())) drawBorders(canvas);');
  edit(`${androidJava}/Decor.java`, 'view.setClipToOutline(clip && !byLayer',
    'view.setClipToOutline((clip || (androidGlass != null && androidGlass.provider.clipOutline && !androidGlass.hasHeaderBlur())) && !byLayer');
  // Drop blurred boxShadow layers (keeping blur <= 0 hard-edge rings such as focus-visible:ring-*) and filter blur/drop-shadow (keeping color matrix) on Android while consuming every ByteBuffer field.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Effects.java', `        int shadows = b.getInt();
        e.shadows = new float[shadows * 5];
        e.shadowColors = new int[shadows];
        for (int i = 0; i < shadows; i++) {
            for (int k = 0; k < 4; k++) e.shadows[i * 5 + k] = b.getFloat() * density;
            e.shadowColors[i] = b.getInt();
            e.shadows[i * 5 + 4] = b.getInt() != 0 ? 1 : 0;
        }
        e.gradients = gradients(b, density);
        e.masks = gradients(b, density);
        e.clipText = b.getInt() != 0;
        e.filters = filters(b, density);
        e.backdrop = filters(b, density);`, `        int shadows = b.getInt();
        if (shadows > 0) {
            float[] rawShadows = new float[shadows * 5];
            int[] rawColors = new int[shadows];
            int kept = 0;
            for (int i = 0; i < shadows; i++) {
                float dx = b.getFloat() * density;
                float dy = b.getFloat() * density;
                float blur = b.getFloat() * density;
                float spread = b.getFloat() * density;
                int color = b.getInt();
                float inset = b.getInt() != 0 ? 1 : 0;
                if (blur > 0) continue;
                rawShadows[kept * 5] = dx;
                rawShadows[kept * 5 + 1] = dy;
                rawShadows[kept * 5 + 2] = blur;
                rawShadows[kept * 5 + 3] = spread;
                rawShadows[kept * 5 + 4] = inset;
                rawColors[kept] = color;
                kept++;
            }
            if (kept > 0) {
                e.shadows = kept == shadows ? rawShadows : java.util.Arrays.copyOf(rawShadows, kept * 5);
                e.shadowColors = kept == shadows ? rawColors : java.util.Arrays.copyOf(rawColors, kept);
            }
        }
        e.gradients = gradients(b, density);
        e.masks = gradients(b, density);
        e.clipText = b.getInt() != 0;
        e.filters = filters(b, density);
        e.filters.blur = 0;
        e.filters.shadow = false;
        e.filters.shadowDx = 0;
        e.filters.shadowDy = 0;
        e.filters.shadowBlur = 0;
        e.filters.shadowColor = 0;
        e.backdrop = filters(b, density);`);
  // Avoid double full-subtree measure/layout when ScrollBox content size changes: Core sizes every child directly via Box.place.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java', `        @Override
        protected void onMeasure(int widthSpec, int heightSpec) {
            int w = Math.max(contentWidth, MeasureSpec.getSize(widthSpec));
            int h = Math.max(contentHeight, MeasureSpec.getSize(heightSpec));
            super.onMeasure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY));
        }`, `        boolean selfSizedOnly;

        @Override
        protected void onMeasure(int widthSpec, int heightSpec) {
            int w = Math.max(contentWidth, MeasureSpec.getSize(widthSpec));
            int h = Math.max(contentHeight, MeasureSpec.getSize(heightSpec));
            if (selfSizedOnly) {
                setMeasuredDimension(w, h);
                return;
            }
            super.onMeasure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY));
        }

        @Override
        protected void onLayout(boolean changed, int l, int t, int r, int b) {
            if (selfSizedOnly) return;
            super.onLayout(changed, l, t, r, b);
        }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java', `            int w = Math.max(width, scroller.getWidth()), h = Math.max(height, scroller.getHeight());
            content.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY));
            content.layout(0, 0, w, h);
            content.requestLayout();`, `            int w = Math.max(width, scroller.getWidth()), h = Math.max(height, scroller.getHeight());
            int pl = scroller.getPaddingLeft(), pt = scroller.getPaddingTop();
            if (w != content.getWidth() || h != content.getHeight() || pl != content.getLeft() || pt != content.getTop()) {
                content.selfSizedOnly = true;
                try {
                    content.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY));
                    content.layout(pl, pt, pl + w, pt + h);
                } finally {
                    content.selfSizedOnly = false;
                }
                int maxX = Math.max(0, w - (scroller.getWidth() - pl - scroller.getPaddingRight()));
                int maxY = Math.max(0, h - (scroller.getHeight() - pt - scroller.getPaddingBottom()));
                int sx = scroller.getScrollX(), sy = scroller.getScrollY();
                if (sx > maxX || sy > maxY) {
                    scroller.scrollTo(Math.min(sx, maxX), Math.min(sy, maxY));
                }
            }`);
  // Keep upward flings alive when anchoring expands content above the viewport; otherwise OverScroller hits minX=0 and stalls early.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java', `        void start(int pos, int velocity, int max, boolean bounces) {
            bounded = bounces;
            smooth = false;
            this.max = Math.max(0, max);
            dir = Integer.signum(velocity);
            shift = 0;
            last = 0;
            if (bounded) {
                // No overfling: the scroll view clamps every position to its content, so a curve past the end
                // never shows, yet it kept running there. Content that grew under it (a page appended to a
                // list resting at its end) let the clamped positions through: the view jumped past where the
                // fling had stopped and sprang back.
                curve.fling(pos, 0, velocity, 0, 0, Math.max(0, max), 0, 0, 0, 0);
            } else {
                // Keep the release curve but consume deltas against the live view.
                // A layout or anchor adjustment must not restart the curve.
                curve.fling(0, 0, velocity, 0, Integer.MIN_VALUE, Integer.MAX_VALUE, 0, 0, 0, 0);
            }
        }`, `        void start(int pos, int velocity, int max, boolean bounces) {
            bounded = false;
            smooth = false;
            shift = 0;
            last = 0;
            // Always track relative fling deltas against the live scroll position so mid-fling content expansion
            // (e.g. unmeasured transcript items expanding above the viewport) never hits a stale minX=0 boundary.
            curve.fling(0, 0, velocity, 0, Integer.MIN_VALUE, Integer.MAX_VALUE, 0, 0, 0, 0);
        }`);
  // Raise the engine thread priority on Android (like Apple's QOS_CLASS_USER_INTERACTIVE) so layout/text measurement stays responsive under fling load.
  edit('crates/nsh-engine/src/lib.rs', `fn raise_thread_priority() {
    #[cfg(target_vendor = "apple")]
    // SAFETY: changes the QoS class of the calling thread only.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE, 0);
    }
}`, `fn raise_thread_priority() {
    #[cfg(target_vendor = "apple")]
    // SAFETY: changes the QoS class of the calling thread only.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE, 0);
    }
    #[cfg(target_os = "android")]
    // SAFETY: sets niceness for the calling thread only (TID 0 = current thread).
    unsafe {
        let _ = libc::setpriority(libc::PRIO_PROCESS as _, 0, -4);
    }
}`);
  // Cap urgent bindings per commit when flinging into unmeasured items so a single frame never stalls binding dozens of estimated rows at once.
  edit('crates/nsh-core/src/core/list.rs', `        let new = binds.len();
        for slot in 0..self.slots.len() {
            let s = self.slots[slot];
            let Some(i) = s.index else { continue };
            if s.requested == Some(i) {
                continue;
            }
            if (!self.paced && !hold)
                || sticky == Some(i)
                || before == Some(i)
                || kept.contains(&i)
                || self.item_overlaps(i, start, end)
            {
                self.slots[slot].requested = Some(i);
                self.slots[slot].stale = false;
                binds.push((slot as u32, i));
            }
        }`, `        let new = binds.len();
        let mut urgent_ahead: Vec<(f32, usize, u32)> = Vec::new();
        for slot in 0..self.slots.len() {
            let s = self.slots[slot];
            let Some(i) = s.index else { continue };
            if s.requested == Some(i) {
                continue;
            }
            let in_viewport = self.item_overlaps(i, at, at + self.viewport);
            if (!self.paced && !hold)
                || sticky == Some(i)
                || before == Some(i)
                || kept.contains(&i)
                || in_viewport
            {
                self.slots[slot].requested = Some(i);
                self.slots[slot].stale = false;
                binds.push((slot as u32, i));
            } else if !hold && self.item_overlaps(i, start, end) {
                let top = self.item_at(i);
                let dist = if top >= at + self.viewport {
                    top - (at + self.viewport)
                } else {
                    (at - (top + self.row_size(self.row_of(i)))).max(0.0)
                };
                urgent_ahead.push((dist, slot, i));
            }
        }
        if !urgent_ahead.is_empty() {
            urgent_ahead.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
            for (_, slot, i) in urgent_ahead.into_iter().take(4) {
                self.slots[slot].requested = Some(i);
                self.slots[slot].stale = false;
                binds.push((slot as u32, i));
            }
        }`);
  // Keep ScrollView content unclipped while adding bottom scroll room for settled detent bottom sheets
  // (scroller already sets clipToPadding(false), so content renders edge-to-edge with zero white band
  // during opening, dragging, and springing).
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java',
    '    private int insetTop, insetRight, insetBottom, insetLeft, keyboardPadding;',
    '    private int insetTop, insetRight, insetBottom, insetLeft, keyboardPadding, sheetPadding;');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java',
    '        scroller.setPadding(insetLeft, insetTop, insetRight, insetBottom + keyboardPadding);\n        scroller.setClipToPadding(false);',
    '        scroller.setPadding(insetLeft, insetTop, insetRight, insetBottom + keyboardPadding + sheetPadding);\n        scroller.setClipToPadding(false);');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java',
    `    /** Room below the content (keyboard avoidance), under \`contentInset\`. */
    void setContentPaddingBottom(int px) {
        keyboardPadding = px;
        scroller.setPadding(insetLeft, insetTop, insetRight, insetBottom + keyboardPadding);
        if (fading) scroller.invalidate();
    }`,
    `    /** Room below the content (keyboard avoidance), under \`contentInset\`. */
    void setContentPaddingBottom(int px) {
        keyboardPadding = px;
        scroller.setPadding(insetLeft, insetTop, insetRight, insetBottom + keyboardPadding + sheetPadding);
        if (fading) scroller.invalidate();
    }

    /** Extra bottom scroll room when inside a detent bottom sheet clipped below the screen edge. */
    void setSheetPaddingBottom(int px) {
        int next = Math.max(0, px);
        if (sheetPadding == next) return;
        boolean shrank = next < sheetPadding;
        sheetPadding = next;
        scroller.setPadding(insetLeft, insetTop, insetRight, insetBottom + keyboardPadding + sheetPadding);
        if (fading) scroller.invalidate();
        if (shrank && !horizontal && !(scroller instanceof ZScroll)) {
            int maxY = Math.max(0, content.getHeight() + scroller.getPaddingTop() + scroller.getPaddingBottom() - scroller.getHeight());
            if (scroller.getScrollY() > maxY) {
                scroller.scrollTo(scroller.getScrollX(), maxY);
            }
        }
    }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java',
    '        scroller.setOverScrollMode(bounces ? OVER_SCROLL_IF_CONTENT_SCROLLS : OVER_SCROLL_NEVER);\n        scroller.setPadding(insetLeft, insetTop, insetRight, insetBottom + keyboardPadding);\n        if (fading) scroller.invalidate();',
    '        scroller.setOverScrollMode(bounces ? OVER_SCROLL_IF_CONTENT_SCROLLS : OVER_SCROLL_NEVER);\n        scroller.setPadding(insetLeft, insetTop, insetRight, insetBottom + keyboardPadding + sheetPadding);\n        if (fading) scroller.invalidate();');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java',
    `        int end = horizontal ? barRight : barBottom + keyboardPadding;
        // How far to move the bar across, towards the content: the horizontal bar sits at the bottom, the vertical
        // one on the side the platform puts it (the left in a right-to-left layout).
        int shift;
        if (horizontal) {
            shift = v.getPaddingBottom() - (barBottom + keyboardPadding);`,
    `        int end = horizontal ? barRight : barBottom + keyboardPadding + sheetPadding;
        // How far to move the bar across, towards the content: the horizontal bar sits at the bottom, the vertical
        // one on the side the platform puts it (the left in a right-to-left layout).
        int shift;
        if (horizontal) {
            shift = v.getPaddingBottom() - (barBottom + keyboardPadding + sheetPadding);`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java',
    '            boolean intercept = enabled && !jsBlocked && !gateBlocked && super.onInterceptTouchEvent(e);',
    '            if (e.getActionMasked() == MotionEvent.ACTION_DOWN) mounter.syncSheetScrollInset(ScrollBox.this);\n            boolean intercept = enabled && !jsBlocked && !gateBlocked && super.onInterceptTouchEvent(e);');
  // Dismiss host keyboard on modal show, ignore dying host IME insets when no modal editor has focus,
  // and prevent host IME exit insets from lifting a newly shown modal sheet to its largest detent (98%)
  // and snapping back to 72%.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ModalHost.java',
    `        away = false;
        awayFocus = null;
        present();`,
    `        away = false;
        awayFocus = null;
        mounter.hideKeyboardIn(mounter.host);
        present();`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ModalHost.java',
    '            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);',
    '            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ModalHost.java',
    '        mounter.hideKeyboardIn(container);\n        // The inset this window reported goes back to the activity, which\n        // learns about its own keyboard again the next time it shows one.\n        mounter.host.keyboardFromModal(0);',
    '        mounter.hideKeyboardIn(container);\n        container.keyboard = 0;\n        // The inset this window reported goes back to the activity, which\n        // learns about its own keyboard again the next time it shows one.\n        mounter.host.keyboardFromModal(0);');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ModalHost.java',
    `        @Override
        public WindowInsets onApplyWindowInsets(WindowInsets insets) {
            int ime = keyboardHeight(insets);
            if (ime != keyboard) {`,
    `        @Override
        public WindowInsets onApplyWindowInsets(WindowInsets insets) {
            int rawIme = keyboardHeight(insets);
            View focus = findFocus();
            int ime = (rawIme > 0 && focus != null && focus.onCheckIsTextEditor()) ? rawIme : 0;
            if (ime != keyboard) {`);
  // Ignore an already-open host keyboard when a bottom sheet starts presenting (it is being dismissed
  // by the modal) so detent sheets open directly at their initial detent (e.g. 72%) without jumping
  // to the largest detent (98%) and snapping back once the host IME finishes hiding.
  edit('crates/nsh-base/src/sheet.rs',
    `    // Detents make their own translation and fade, only while the sheet
    // shows with some (\`Detents::graph\`): a sheet without them makes no
    // more of the graph than the nodes above.
    let presented_height = signal(None::<Points>);
    let detents = Detents::new(&props, cx, motion, presented_height);`,
    `    let ignore_host_keyboard = signal(false);
    let was_shown = stored(false);
    effect(move || {
        let shown = motion.shown.get();
        let lifted = keyboard_lift() > Points::ZERO;
        if shown && !was_shown.replace(true) {
            if lifted {
                ignore_host_keyboard.set(true);
                dismiss_keyboard();
            } else if ignore_host_keyboard.get_untracked() {
                ignore_host_keyboard.set(false);
            }
        } else if !shown {
            was_shown.replace(false);
            if ignore_host_keyboard.get_untracked() {
                ignore_host_keyboard.set(false);
            }
        } else if !lifted && ignore_host_keyboard.get_untracked() {
            ignore_host_keyboard.set(false);
        }
    });
    // Detents make their own translation and fade, only while the sheet
    // shows with some (\`Detents::graph\`): a sheet without them makes no
    // more of the graph than the nodes above.
    let presented_height = signal(None::<Points>);
    let detents = Detents::new(&props, cx, motion, presented_height, ignore_host_keyboard);`);
  edit('crates/nsh-base/src/sheet.rs',
    `                    let lift = keyboard_lift();
                    let above = Length::from(lift);`,
    `                    let lift = sheet_keyboard_lift(motion.shown, ignore_host_keyboard);
                    let above = Length::from(lift);`);
  edit('crates/nsh-base/src/sheet.rs',
    `                .inline_style(move || {
                    let style = props.popup_style.get();
                    let lift = keyboard_lift();
                    if props.side.get() != Placement::Bottom || lift <= Points::ZERO {`,
    `                .inline_style(move || {
                    let style = props.popup_style.get();
                    let lift = sheet_keyboard_lift(motion.shown, ignore_host_keyboard);
                    if props.side.get() != Placement::Bottom || lift <= Points::ZERO {`);
  edit('crates/nsh-base/src/sheet.rs',
    `    /// A finger moves it.
    dragging: Stored<bool>,
    owner: Owner,
}

impl Detents {
    fn new(
        props: &SheetProps,
        cx: Scope<SheetEvent>,
        motion: SheetMotion,
        presented_height: Signal<Option<Points>>,
    ) -> Self {`,
    `    /// A finger moves it.
    dragging: Stored<bool>,
    ignore_host_keyboard: Signal<bool>,
    owner: Owner,
}

fn sheet_keyboard_lift(shown: Signal<bool>, ignore_host_keyboard: Signal<bool>) -> Points {
    if !shown.get() || ignore_host_keyboard.get() {
        Points::ZERO
    } else {
        keyboard_lift()
    }
}

impl Detents {
    fn new(
        props: &SheetProps,
        cx: Scope<SheetEvent>,
        motion: SheetMotion,
        presented_height: Signal<Option<Points>>,
        ignore_host_keyboard: Signal<bool>,
    ) -> Self {`);
  edit('crates/nsh-base/src/sheet.rs',
    `        let resting = computed(move || {
            if keyboard_lift() > Points::ZERO {`,
    `        let resting = computed(move || {
            if sheet_keyboard_lift(motion.shown, ignore_host_keyboard) > Points::ZERO {`);
  edit('crates/nsh-base/src/sheet.rs',
    `            aimed: stored(None),
            dragging: stored(false),
            owner: Owner::current(),`,
    `            aimed: stored(None),
            dragging: stored(false),
            ignore_host_keyboard,
            owner: Owner::current(),`);
  edit('crates/nsh-base/src/sheet.rs',
    `        let footer = if keyboard_lift() > Points::ZERO {`,
    `        let footer = if sheet_keyboard_lift(self.motion.shown, self.ignore_host_keyboard) > Points::ZERO {`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/NshView.java',
    '        float reported = modalKeyboard > 0 ? modalKeyboard : ime;',
    '        float reported = mounter.hasShownModal() ? modalKeyboard : ime;');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/NshView.java',
    `    void keyboardFromModal(int px) {
        if (modalKeyboard == px) return;
        modalKeyboard = px;
        publishEnvironment(getRootWindowInsets());
    }`,
    `    void keyboardFromModal(int px) {
        if (modalKeyboard == px) return;
        modalKeyboard = px;
        publishEnvironment(getRootWindowInsets());
    }

    /** Re-publish keyboard environment immediately when modals enter or leave the screen. */
    void refreshKeyboardForModals() {
        publishEnvironment(getRootWindowInsets());
    }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java',
    `        if (modal != null) {
            modal.dismiss();
            // The batch's end updates the back button without it.
            shownModals.remove(modal);
            modals.remove(id);
            touchTrackers.remove(modal.touches());
        }`,
    `        if (modal != null) {
            boolean hadModal = !shownModals.isEmpty();
            modal.dismiss();
            // The batch's end updates the back button without it.
            shownModals.remove(modal);
            modals.remove(id);
            touchTrackers.remove(modal.touches());
            if (hadModal && shownModals.isEmpty()) host.refreshKeyboardForModals();
        }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java',
    '                case 2: v.setTranslationY(value * density); break;',
    '                case 2: v.setTranslationY(value * density); if (!shownModals.isEmpty() && v.getRootView() != host.getRootView()) scheduleModalScrollInsets(); break;');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java',
    `        for (int id : dirtyModals) {
            ModalHost modal = modals.get(id);
            if (modal == null) continue;
            if (hosts.get(id, -1) >= 0) {
                modal.show();
                shownModals.remove(modal);
                shownModals.add(modal);
                modal.statusBar(Math.max(barStyle, 0), barHidden, night());
            } else {
                modal.dismiss();
                shownModals.remove(modal);
            }
        }
        dirtyModals.clear();`,
    `        boolean hadModals = !shownModals.isEmpty();
        for (int id : dirtyModals) {
            ModalHost modal = modals.get(id);
            if (modal == null) continue;
            if (hosts.get(id, -1) >= 0) {
                modal.show();
                shownModals.remove(modal);
                shownModals.add(modal);
                modal.statusBar(Math.max(barStyle, 0), barHidden, night());
            } else {
                modal.dismiss();
                shownModals.remove(modal);
            }
        }
        dirtyModals.clear();
        if (hadModals != !shownModals.isEmpty()) host.refreshKeyboardForModals();
        if (!shownModals.isEmpty()) scheduleModalScrollInsets();`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java',
    `    /** A modal closed itself (\`closeOnEscape\`): the back button no longer goes to it. */
    void modalClosed(ModalHost modal) {
        shownModals.remove(modal);
        updateBack();
    }`,
    `    /** A modal closed itself (\`closeOnEscape\`): the back button no longer goes to it. */
    void modalClosed(ModalHost modal) {
        boolean hadModal = !shownModals.isEmpty();
        shownModals.remove(modal);
        updateBack();
        if (hadModal && shownModals.isEmpty()) host.refreshKeyboardForModals();
    }

    private final Runnable syncModalScrollInsetsTask = this::syncAllModalScrollInsets;

    private void scheduleModalScrollInsets() {
        host.removeCallbacks(syncModalScrollInsetsTask);
        host.postDelayed(syncModalScrollInsetsTask, 80);
    }

    private void syncAllModalScrollInsets() {
        for (ModalHost modal : shownModals) {
            if (!modal.shown()) continue;
            syncModalScrollSubtree(modal.root, modal.root, 0f, false);
        }
    }

    private void syncModalScrollSubtree(View view, Box modalRoot, float accumulatedTy, boolean bottomDocked) {
        float ty = accumulatedTy + (view == modalRoot ? 0f : view.getTranslationY());
        boolean docked = bottomDocked;
        int rootHeight = modalRoot.getHeight();
        if (!docked && view.getParent() == modalRoot && view.getTranslationY() > 0.5f && rootHeight > 0 && view.getBottom() >= rootHeight - 2) {
            docked = true;
        }
        if (view instanceof ScrollBox) {
            applyModalSheetInset((ScrollBox) view, modalRoot, ty, docked);
        }
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            for (int i = 0; i < group.getChildCount(); i++) {
                syncModalScrollSubtree(group.getChildAt(i), modalRoot, ty, docked);
            }
        }
    }

    void syncSheetScrollInset(ScrollBox scroll) {
        if (shownModals.isEmpty() || scroll.getRootView() == host.getRootView()) return;
        ModalHost owner = null;
        for (ModalHost modal : shownModals) {
            if (!modal.shown()) continue;
            for (android.view.ViewParent p = scroll.getParent(); p instanceof View; p = p.getParent()) {
                if (p == modal.root) {
                    owner = modal;
                    break;
                }
            }
            if (owner != null) break;
        }
        if (owner == null) return;
        float ty = 0f;
        boolean docked = false;
        int rootHeight = owner.root.getHeight();
        for (android.view.ViewParent p = scroll.getParent(); p instanceof View && p != owner.root; p = p.getParent()) {
            View pv = (View) p;
            ty += pv.getTranslationY();
            if (pv.getParent() == owner.root && pv.getTranslationY() > 0.5f && rootHeight > 0 && pv.getBottom() >= rootHeight - 2) {
                docked = true;
            }
        }
        applyModalSheetInset(scroll, owner.root, ty, docked);
    }

    private void applyModalSheetInset(ScrollBox scroll, Box modalRoot, float ty, boolean docked) {
        int rootHeight = modalRoot.getHeight();
        if (!docked || ty <= 0.5f || rootHeight <= 0) {
            scroll.setSheetPaddingBottom(0);
            return;
        }
        // Ignore entrance/dismissal off-screen translations.
        if (ty >= rootHeight * 0.65f) return;
        int maxInset = Math.max(0, scroll.getHeight() - px(48));
        scroll.setSheetPaddingBottom(Math.min(Math.round(ty), maxInset));
    }`);
  // NSH handles aggregated visibility. A visible view can also gain or lose its drawable area without changing visibility.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', '        keyframeAnimators.put(id, a);',
    `        if (fx.iterations < 0) {
            View.OnLayoutChangeListener size = (view, l, t, r, b, ol, ot, or, ob) -> {
                if ((r > l && b > t) != (or > ol && ob > ot)) {
                    keyframeVisibility(id, view.isShown() && view.getWindowVisibility() == View.VISIBLE);
                }
            };
            v.addOnLayoutChangeListener(size);
            a.addListener(new android.animation.AnimatorListenerAdapter() {
                @Override public void onAnimationEnd(Animator animation) {
                    v.removeOnLayoutChangeListener(size);
                }
            });
        }
        keyframeAnimators.put(id, a);`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', '        if (visible && animator.isPaused()) {',
    `        View target = views.get(id);
        visible = visible && target != null && target.getWidth() > 0 && target.getHeight() > 0;
        if (visible && animator.isPaused()) {`);
  // Mark empty-frame display:none Box subtrees (0x0 without overflow or shader) as GONE so HWUI skips
  // syncing thousands of hidden descendant RenderNodes during prepareTree.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Decor.java', `    /** \`visibility: hidden\`. */
    boolean hidden;

    /** Hides \`view\` while it is turned away, with \`backfaceVisibility: hidden\`,
     * or \`visibility: hidden\`. */
    void applyBackface(View view) {
        boolean away = hidden;
        if (backfaceHidden && !away) {
            double rx = Math.toRadians(view.getRotationX()), ry = Math.toRadians(view.getRotationY());
            away = Math.cos(rx) * Math.cos(ry) < 0;
        }
        int visibility = away ? View.INVISIBLE : View.VISIBLE;
        if (view.getVisibility() != visibility) view.setVisibility(visibility);
    }`, `    /** \`visibility: hidden\`. */
    boolean hidden;
    /** Hidden by an empty 0x0 Box frame (\`display: none\`). */
    boolean collapsed;

    /** Hides \`view\` while it is turned away, with \`backfaceVisibility: hidden\`,
     * or \`visibility: hidden\`, or collapsed to an empty 0x0 frame. */
    void applyBackface(View view) {
        if (collapsed) {
            if (view.getVisibility() != View.GONE) view.setVisibility(View.GONE);
            return;
        }
        boolean away = hidden;
        if (backfaceHidden && !away) {
            double rx = Math.toRadians(view.getRotationX()), ry = Math.toRadians(view.getRotationY());
            away = Math.cos(rx) * Math.cos(ry) < 0;
        }
        int visibility = away ? View.INVISIBLE : View.VISIBLE;
        if (view.getVisibility() != visibility) view.setVisibility(visibility);
    }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Box.java', `    /** Places \`v\` at its frame right away (no layout pass). */
    static void place(View v) {
        Frame f = frame(v);
        int w = f.right - f.left, h = f.bottom - f.top;
        f.width = w;
        f.height = h;
        v.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY));
        v.layout(f.left, f.top, f.right, f.bottom);
    }`, `    /** Updates collapsed GONE visibility for 0x0 Box subtrees that do not overflow or host a shader. */
    void syncCollapsed() {
        Frame f = frame(this);
        boolean collapse = getClass() == Box.class
                && !contentWrapper
                && id != 1
                && !(getParent() instanceof StackBox.ScreenBox)
                && f.mover == null
                && f.right <= f.left
                && f.bottom <= f.top
                && overflow == null
                && !hasShader();
        if (decor.collapsed != collapse) {
            decor.collapsed = collapse;
            decor.applyBackface(this);
        }
    }

    /** Places \`v\` at its frame right away (no layout pass). */
    static void place(View v) {
        Frame f = frame(v);
        int w = f.right - f.left, h = f.bottom - f.top;
        f.width = w;
        f.height = h;
        v.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY));
        v.layout(f.left, f.top, f.right, f.bottom);
        if (v instanceof Box) ((Box) v).syncCollapsed();
    }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `                        ((Box) v).overflow = some
                                ? new android.graphics.RectF(x * density, y * density, (x + w) * density, (y + h) * density)
                                : null;`, `                        ((Box) v).overflow = some
                                ? new android.graphics.RectF(x * density, y * density, (x + w) * density, (y + h) * density)
                                : null;
                        ((Box) v).syncCollapsed();`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java',
    '                    if (v instanceof Box) ((Box) v).setShader(on, role, overflow, inputs);',
    '                    if (v instanceof Box) { ((Box) v).setShader(on, role, overflow, inputs); ((Box) v).syncCollapsed(); }');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `                @Override
                public void onAnimationEnd(Animator animation) {
                    if (f.mover == animation) f.mover = null;
                    if (v instanceof Box) ((Box) v).followEnded(animation);
                }`, `                @Override
                public void onAnimationEnd(Animator animation) {
                    if (f.mover == animation) {
                        f.mover = null;
                        if (v instanceof Box) ((Box) v).syncCollapsed();
                    }
                    if (v instanceof Box) ((Box) v).followEnded(animation);
                }`);
  // Use drawRect / drawRoundRect for uniform-radius gradients too so HWUI avoids generic path masks.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Decor.java', `        Path box = rounded() ? shape(b, 0, path()) : null;
        for (int i = gradients.length - 1; i >= 0; i--) {
            p.setShader(shader(gradients[i], b));
            p.setColor(0xff000000);
            if (box != null) canvas.drawPath(box, p);
            else canvas.drawRect(b, p);
            p.setShader(null);
        }`, `        boolean simple = uniformRadius();
        float r = simple ? fit(b)[0] : 0f;
        Path box = simple ? null : (rounded() ? shape(b, 0, path()) : null);
        RectF rr = (simple && r > 0f) ? rect() : null;
        if (rr != null) rr.set(b);
        for (int i = gradients.length - 1; i >= 0; i--) {
            p.setShader(shader(gradients[i], b));
            p.setColor(0xff000000);
            if (simple) {
                if (r <= 0f) canvas.drawRect(b, p);
                else canvas.drawRoundRect(rr, r, r, p);
            } else if (box != null) {
                canvas.drawPath(box, p);
            } else {
                canvas.drawRect(b, p);
            }
            p.setShader(null);
        }`);
  // Use drawRoundRect for plain uniform-radius fills and uniform solid borders so Skia avoids generic path tessellation.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Decor.java', `        if (Color.alpha(fill) > 0) {
            Paint p = paint();
            p.setStyle(Paint.Style.FILL);
            p.setColor(fill);
            if (rounded()) canvas.drawPath(shape(b, 0, path()), p);
            else canvas.drawRect(b, p);
        }`, `        if (Color.alpha(fill) > 0) {
            Paint p = paint();
            p.setStyle(Paint.Style.FILL);
            p.setColor(fill);
            if (uniformRadius()) {
                float r = fit(b)[0];
                if (r <= 0f) canvas.drawRect(b, p);
                else {
                    RectF rr = rect();
                    rr.set(b);
                    canvas.drawRoundRect(rr, r, r, p);
                }
            } else if (rounded()) {
                canvas.drawPath(shape(b, 0, path()), p);
            } else {
                canvas.drawRect(b, p);
            }
        }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Decor.java', `                canvas.drawPath(shape(b, w / 2, path()), p);`, `                if (borderStyle == 0 && uniformRadius()) {
                    float inset = w / 2f;
                    float r = Math.max(0f, fit(b)[0] - inset);
                    RectF rr = rect();
                    rr.set(b.left + inset, b.top + inset, b.right - inset, b.bottom - inset);
                    if (r <= 0f) canvas.drawRect(rr, p);
                    else canvas.drawRoundRect(rr, r, r, p);
                } else {
                    canvas.drawPath(shape(b, w / 2, path()), p);
                }`);
  // Avoid offscreen saveLayer on undecorated Box wrappers with disjoint non-overlapping children.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Box.java', `    @Override
    public boolean hasOverlappingRendering() {
        if (decor.hasOuterShadows()) return false;
        if (getClass() == Box.class
                && getChildCount() == 0
                && !hasShader()
                && getForeground() == null
                && (getBackground() == null || getBackground() == decor)
                && decor.hasSingleDecoration()) {
            return false;
        }
        return true;
    }`, `    @Override
    public boolean hasOverlappingRendering() {
        if (decor.hasOuterShadows()) return false;
        if (getClass() == Box.class
                && !hasShader()
                && getForeground() == null
                && (getBackground() == null || getBackground() == decor)) {
            int count = getChildCount();
            if (count == 0 && decor.hasSingleDecoration()) return false;
            if (count > 0 && count <= 4 && !decor.hasAnyDecoration()) {
                for (int i = 0; i < count; i++) {
                    View a = getChildAt(i);
                    if (a == null || a.getVisibility() != VISIBLE || a.getWidth() <= 0 || a.getHeight() <= 0) continue;
                    if (a.hasOverlappingRendering()
                            || a.getTranslationX() != 0f || a.getTranslationY() != 0f
                            || a.getRotation() != 0f || a.getRotationX() != 0f || a.getRotationY() != 0f
                            || a.getScaleX() != 1f || a.getScaleY() != 1f) {
                        return true;
                    }
                    int al = a.getLeft(), at = a.getTop(), ar = a.getRight(), ab = a.getBottom();
                    for (int j = i + 1; j < count; j++) {
                        View b = getChildAt(j);
                        if (b == null || b.getVisibility() != VISIBLE || b.getWidth() <= 0 || b.getHeight() <= 0) continue;
                        if (al < b.getRight() && b.getLeft() < ar && at < b.getBottom() && b.getTop() < ab) {
                            return true;
                        }
                    }
                }
                return false;
            }
        }
        return true;
    }`);
  // Allow HWUI to skip Box.onDraw / background drawing when a Box has no decoration, ripple, or shader.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Box.java', `        decor.decorate(this);
        setWillNotDraw(false);
    }`, `        decor.decorate(this);
        setWillNotDraw(true);
    }

    void syncWillNotDraw() {
        boolean needsDraw = shader
                || decor.hasAnyDecoration()
                || decor.clipPath != null
                || getForeground() != null
                || (getBackground() != null && getBackground() != decor);
        if (willNotDraw() == needsDraw) setWillNotDraw(!needsDraw);
    }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Box.java',
    '        shaderInputs = on ? inputs : 0;\n        shaderOverflow = Math.round(Math.max(0, overflow) * mounter.density);',
    '        shaderInputs = on ? inputs : 0;\n        shaderOverflow = Math.round(Math.max(0, overflow) * mounter.density);\n        syncWillNotDraw();');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java',
    '            ((Box) v).setStyleClip(overflow || decor != null && decor.pressesGlass());\n        } else if (v instanceof ScrollBox) {',
    '            ((Box) v).setStyleClip(overflow || decor != null && decor.pressesGlass());\n            ((Box) v).syncWillNotDraw();\n        } else if (v instanceof ScrollBox) {');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `            if (changed) {
                decor.fill = fill;
                for (int i = 0; i < 4; i++) decor.borderColors[i] = look.border(d.borderColors[i]);
                Decor.owner(v).invalidate();
                filled(v);
            }`, `            if (changed) {
                decor.fill = fill;
                for (int i = 0; i < 4; i++) decor.borderColors[i] = look.border(d.borderColors[i]);
                if (Decor.owner(v) instanceof Box) ((Box) Decor.owner(v)).syncWillNotDraw();
                Decor.owner(v).invalidate();
                filled(v);
            }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `        if (f.rippleForeground) {
            v.setForeground(ripple);
        } else {
            v.setBackground(new android.graphics.drawable.LayerDrawable(new android.graphics.drawable.Drawable[] {decor, ripple}));
            if (mask == null) {
                v.addOnAttachStateChangeListener(Decor.UNBOUNDED_RIPPLE);
                if (v.isAttachedToWindow()) Decor.UNBOUNDED_RIPPLE.onViewAttachedToWindow(v);
            }
        }`, `        if (f.rippleForeground) {
            v.setForeground(ripple);
        } else {
            v.setBackground(new android.graphics.drawable.LayerDrawable(new android.graphics.drawable.Drawable[] {decor, ripple}));
            if (mask == null) {
                v.addOnAttachStateChangeListener(Decor.UNBOUNDED_RIPPLE);
                if (v.isAttachedToWindow()) Decor.UNBOUNDED_RIPPLE.onViewAttachedToWindow(v);
            }
        }
        if (v instanceof Box) ((Box) v).syncWillNotDraw();`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `                if (colors) {
                    decor.fill = lerpColor(from.fill, fill, t);
                    for (int i = 0; i < 4; i++) decor.borderColors[i] = lerpColor(from.borderColors[i], borders[i], t);
                    filled(v);
                }`, `                if (colors) {
                    decor.fill = lerpColor(from.fill, fill, t);
                    for (int i = 0; i < 4; i++) decor.borderColors[i] = lerpColor(from.borderColors[i], borders[i], t);
                    if (v instanceof Box) ((Box) v).syncWillNotDraw();
                    filled(v);
                }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `        if ((flags & 1) == 0) return;`,
    `        if ((flags & 1) == 0) { if (v instanceof Box) ((Box) v).syncWillNotDraw(); return; }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `                if (decor != null && decor.fill != color) {
                    decor.fill = color;
                    Decor.owner(v).invalidate();
                    filled(v);
                }`, `                if (decor != null && decor.fill != color) {
                    decor.fill = color;
                    if (Decor.owner(v) instanceof Box) ((Box) Decor.owner(v)).syncWillNotDraw();
                    Decor.owner(v).invalidate();
                    filled(v);
                }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `                if (decor != null && (decor.borderColors[0] != color || decor.borderColors[1] != color
                        || decor.borderColors[2] != color || decor.borderColors[3] != color)) {
                    java.util.Arrays.fill(decor.borderColors, color);
                    Decor.owner(v).invalidate();
                }`, `                if (decor != null && (decor.borderColors[0] != color || decor.borderColors[1] != color
                        || decor.borderColors[2] != color || decor.borderColors[3] != color)) {
                    java.util.Arrays.fill(decor.borderColors, color);
                    if (Decor.owner(v) instanceof Box) ((Box) Decor.owner(v)).syncWillNotDraw();
                    Decor.owner(v).invalidate();
                }`);
  // Support iOS 26-style interactive content-wide swipe-back on Android NavStacks:
  // right-swiping anywhere on a poppable screen follows the finger 1:1 with hardware layers,
  // yields to horizontal scrollable content / focused editors / active text selection / JS responders
  // / right-accepting panActivation views / system predictive back, and commits or springs back cleanly.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `    private void clearJsResponder() {
        for (ScrollBox s : blockedScrolls) s.jsBlocked = false;
        blockedScrolls.clear();
    }`, `    private boolean jsResponderActive;

    boolean hasJsResponder() {
        return jsResponderActive;
    }

    private void clearJsResponder() {
        jsResponderActive = false;
        for (ScrollBox s : blockedScrolls) s.jsBlocked = false;
        blockedScrolls.clear();
    }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `            case 14: {
                boolean block = b.getInt() != 0;
                clearJsResponder();
                if (block && v != null) {`, `            case 14: {
                boolean block = b.getInt() != 0;
                clearJsResponder();
                if (block && v != null) {
                    jsResponderActive = true;`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/StackBox.java', `import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.view.animation.DecelerateInterpolator;`, `import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.view.animation.DecelerateInterpolator;`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/StackBox.java', `    @Override
    public boolean dispatchTouchEvent(android.view.MotionEvent e) {
        // Under a sibling that takes touches there, the touch is that one's (Box.covered).
        if (e.getActionMasked() == android.view.MotionEvent.ACTION_DOWN && Box.covered(this)) return false;
        if (e.getActionMasked() == android.view.MotionEvent.ACTION_DOWN && decor.clipsOut(this, e.getX(), e.getY())) {
            return false;
        }
        return super.dispatchTouchEvent(e);
    }`, `    private static final int SWIPE_IDLE = 0;
    private static final int SWIPE_TRACKING = 1;
    private static final int SWIPE_DRAGGING = 2;
    private static final int SWIPE_REJECTED = 3;
    private static final float SWIPE_SLOPE_RATIO = 1.25f;
    private static final float SWIPE_COMMIT_PROGRESS = 0.30f;
    private static final float SWIPE_FLING_DP_PER_SEC = 600f;
    private static final float SWIPE_CANCEL_FLING_DP_PER_SEC = -400f;

    private int swipeState = SWIPE_IDLE;
    private int swipePointerId = MotionEvent.INVALID_POINTER_ID;
    private float swipeDownX, swipeDownY, swipeStartX, swipeDragX;
    private boolean swipeDownBlocked;
    private VelocityTracker swipeVelocity;

    private boolean canContentSwipe() {
        if (!canSwipe() || transition != null || navTransition != null || navPending != null
                || backProgress >= 0 || getWidth() <= 0) {
            return false;
        }
        View topModal = mounter.topModalWindow();
        if (topModal != null && getRootView() != topModal) return false;
        return !mounter.hasSelection() && !mounter.listensToBack() && !mounter.followsBack()
                && !mounter.hasJsResponder() && mounter.activeGate() == null;
    }

    @Override
    public boolean canScrollHorizontally(int direction) {
        if (direction < 0 && !swipeDownBlocked && swipeState != SWIPE_REJECTED
                && (swipeState == SWIPE_DRAGGING || canContentSwipe())) {
            return true;
        }
        return super.canScrollHorizontally(direction);
    }

    private void onContentSwipeDown(MotionEvent e) {
        resetSwipeTracker();
        ScreenBox top = top();
        if (top == null || !canContentSwipe()) {
            swipeState = SWIPE_REJECTED;
            return;
        }
        float x = e.getX(), y = e.getY();
        swipeDownBlocked = blocksContentSwipe(top, x - top.getLeft() - top.getTranslationX(),
                y - top.getTop() - top.getTranslationY(), e.getRawX(), e.getRawY());
        if (swipeDownBlocked) {
            swipeState = SWIPE_REJECTED;
            return;
        }
        swipeState = SWIPE_TRACKING;
        swipePointerId = e.getPointerId(0);
        swipeDownX = x;
        swipeDownY = y;
        swipeStartX = x;
        swipeDragX = 0f;
        swipeVelocity = VelocityTracker.obtain();
        swipeVelocity.addMovement(e);
    }

    private boolean blocksContentSwipe(View view, float x, float y, float rawX, float rawY) {
        if (view == null || view.getVisibility() != VISIBLE || view.getAlpha() <= 0f) return false;
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            float sx = x + group.getScrollX();
            float sy = y + group.getScrollY();
            for (int i = group.getChildCount() - 1; i >= 0; i--) {
                View child = group.getChildAt(i);
                if (child.getVisibility() != VISIBLE || child.getAlpha() <= 0f) continue;
                float cx = sx - child.getLeft() - child.getTranslationX();
                float cy = sy - child.getTop() - child.getTranslationY();
                if (cx < 0 || cx >= child.getWidth() || cy < 0 || cy >= child.getHeight()) continue;
                if (blocksContentSwipe(child, cx, cy, rawX, rawY)) return true;
            }
        }
        if (view != this && !(view instanceof ScreenBox)) {
            if (view.canScrollHorizontally(-1)) return true;
            if (view instanceof android.widget.AbsSeekBar) return true;
            if (view instanceof android.widget.EditText && view.hasFocus()) return true;
            if (view instanceof android.widget.TextView && ((android.widget.TextView) view).hasSelection()) return true;
            if (view instanceof Box) {
                Box box = (Box) view;
                float[] a = mounter.panActivation(box.id);
                if (a != null) {
                    float probe = Float.isNaN(a[0]) ? 12f : a[0] + 1f;
                    if (TouchTracker.startsAt(a, box, rawX, rawY, mounter.density)
                            && TouchTracker.mayActivate(a, probe, 0f)) {
                        return true;
                    }
                } else if (box.takesPan(100f, 0f)) {
                    return true;
                }
            }
        }
        return false;
    }

    private void resetSwipeTracker() {
        swipeState = SWIPE_IDLE;
        swipePointerId = MotionEvent.INVALID_POINTER_ID;
        swipeDownBlocked = false;
        swipeDragX = 0f;
        if (swipeVelocity != null) {
            swipeVelocity.recycle();
            swipeVelocity = null;
        }
    }

    private void abortContentSwipe() {
        resetSwipeTracker();
    }

    private void ensureLowerSized(ScreenBox lower) {
        int w = getWidth(), h = getHeight();
        if (w <= 0 || h <= 0) return;
        if (lower.getWidth() != w || lower.getHeight() != h) {
            lower.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY),
                    MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY));
            lower.layout(0, 0, w, h);
        }
    }

    private void startContentSwipe(MotionEvent e, int index) {
        swipeState = SWIPE_DRAGGING;
        swipeStartX = e.getX(index);
        swipeDragX = 0f;
        mounter.cancelTouches();
        ScreenBox lower = shown.get(shown.size() - 2);
        ScreenBox upper = top();
        lower.setVisibility(VISIBLE);
        lower.setAlpha(1);
        ensureLowerSized(lower);
        slideLayer(lower);
        slideLayer(upper);
        place(lower, upper, 0f, getWidth(), false);
        invalidate();
    }

    private void updateContentSwipe(float dragX) {
        if (swipeState != SWIPE_DRAGGING || shown.size() < 2) return;
        int w = getWidth();
        if (w <= 0) return;
        swipeDragX = Math.max(0f, Math.min(w, dragX));
        place(shown.get(shown.size() - 2), top(), swipeDragX / w, w, false);
        invalidate();
    }

    static boolean shouldCommitContentSwipe(float width, float dragX, float velocityX, float slop, float density) {
        if (width <= 0f || dragX <= 0f) return false;
        float progress = dragX / width;
        float flingThreshold = SWIPE_FLING_DP_PER_SEC * density;
        float cancelFlingThreshold = SWIPE_CANCEL_FLING_DP_PER_SEC * density;
        if (velocityX >= flingThreshold && dragX > slop) return true;
        return velocityX > cancelFlingThreshold && progress >= SWIPE_COMMIT_PROGRESS;
    }

    static int swipePopDuration(float width, float progress, float velocityX) {
        float clamped = Math.max(0f, Math.min(1f, progress));
        float remaining = (1f - clamped) * Math.max(1f, width);
        int base = Math.round(280f * (1f - clamped));
        if (velocityX > 0f) {
            int byVelocity = Math.round((remaining / velocityX) * 1000f * 1.35f);
            base = Math.min(base, byVelocity);
        }
        return Math.max(110, Math.min(280, base));
    }

    private void commitContentSwipe(float velocityX) {
        int w = getWidth();
        float progress = w > 0 ? Math.max(0f, Math.min(1f, swipeDragX / w)) : 0f;
        resetSwipeTracker();
        ScreenBox upper = top();
        if (upper == null || !isVisibleStack()) {
            settle(new ArrayList<>());
            return;
        }
        if (mounter.wants(upper.id, Native.BACK_REQUEST)) mounter.event(upper.id, Native.BACK_REQUEST);
        if (upper.preventBack || shown.size() < 2) {
            cancelContentSwipeFrom(progress);
            return;
        }
        finishNav();
        ScreenBox lower = shown.get(shown.size() - 2);
        mounter.hideKeyboardIn(upper);
        shown.remove(shown.size() - 1);
        popped.add(upper.id);
        List<ScreenBox> leaving = new ArrayList<>();
        leaving.add(upper);
        int duration = swipePopDuration(w, progress, velocityX);
        animate(lower, upper, false, false, progress, leaving, false, duration);
        syncBottomBar(true);
        mounter.event(upper.id, Native.DISMISS);
    }

    private void cancelContentSwipe() {
        int w = getWidth();
        float progress = w > 0 ? Math.max(0f, Math.min(1f, swipeDragX / w)) : 0f;
        resetSwipeTracker();
        cancelContentSwipeFrom(progress);
    }

    private void cancelContentSwipeFrom(float progress) {
        if (shown.size() < 2) {
            settle(new ArrayList<>());
            return;
        }
        List<ScreenBox> none = new ArrayList<>();
        if (progress <= 0.001f) {
            settle(none);
            return;
        }
        if (transition != null) transition.cancel();
        ScreenBox lower = shown.get(shown.size() - 2), upper = top();
        android.animation.ValueAnimator a = android.animation.ValueAnimator.ofFloat(progress, 0f);
        a.setDuration(Math.max(130, Math.min(220, Math.round(220f * progress))));
        a.setInterpolator(new DecelerateInterpolator(1.8f));
        a.addUpdateListener(x -> {
            place(lower, upper, (float) x.getAnimatedValue(), getWidth(), false);
            invalidate();
        });
        a.addListener(new AnimatorListenerAdapter() {
            private boolean cancelled;

            @Override
            public void onAnimationCancel(Animator animation) {
                cancelled = true;
            }

            @Override
            public void onAnimationEnd(Animator animation) {
                if (!cancelled) settle(none);
            }
        });
        transition = a;
        a.start();
    }

    @Override
    public boolean dispatchTouchEvent(android.view.MotionEvent e) {
        int action = e.getActionMasked();
        // Under a sibling that takes touches there, the touch is that one's (Box.covered).
        if (action == MotionEvent.ACTION_DOWN && Box.covered(this)) return false;
        if (action == MotionEvent.ACTION_DOWN && decor.clipsOut(this, e.getX(), e.getY())) {
            return false;
        }
        if (action == MotionEvent.ACTION_DOWN) {
            onContentSwipeDown(e);
        } else if (action == MotionEvent.ACTION_POINTER_DOWN) {
            if (swipeState == SWIPE_TRACKING) swipeState = SWIPE_REJECTED;
        } else if (action == MotionEvent.ACTION_MOVE && swipeState == SWIPE_TRACKING) {
            if (swipeVelocity != null) swipeVelocity.addMovement(e);
            int index = e.findPointerIndex(swipePointerId);
            if (index < 0 || !canContentSwipe()) {
                swipeState = SWIPE_REJECTED;
            } else {
                float dx = e.getX(index) - swipeDownX;
                float dy = e.getY(index) - swipeDownY;
                int slop = ViewConfiguration.get(getContext()).getScaledTouchSlop();
                if (dx < -slop || (Math.abs(dy) > slop && dx <= Math.abs(dy) * SWIPE_SLOPE_RATIO)) {
                    swipeState = SWIPE_REJECTED;
                }
            }
        }
        boolean handled = super.dispatchTouchEvent(e);
        if ((action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) && swipeState != SWIPE_DRAGGING) {
            resetSwipeTracker();
        }
        return handled;
    }

    @Override
    public boolean onInterceptTouchEvent(MotionEvent e) {
        if (swipeState == SWIPE_DRAGGING) return true;
        if (e.getActionMasked() == MotionEvent.ACTION_MOVE && swipeState == SWIPE_TRACKING) {
            int index = e.findPointerIndex(swipePointerId);
            if (index < 0 || !canContentSwipe()) {
                swipeState = SWIPE_REJECTED;
                return false;
            }
            float dx = e.getX(index) - swipeDownX;
            float dy = e.getY(index) - swipeDownY;
            int slop = ViewConfiguration.get(getContext()).getScaledTouchSlop();
            if (dx > slop && dx > Math.abs(dy) * SWIPE_SLOPE_RATIO) {
                startContentSwipe(e, index);
                return true;
            }
            if (dx < -slop || Math.abs(dy) > slop) {
                swipeState = SWIPE_REJECTED;
            }
        }
        return super.onInterceptTouchEvent(e);
    }

    @Override
    public boolean onTouchEvent(MotionEvent e) {
        if (swipeState != SWIPE_DRAGGING) return super.onTouchEvent(e);
        if (swipeVelocity != null) swipeVelocity.addMovement(e);
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_MOVE: {
                int index = e.findPointerIndex(swipePointerId);
                if (index >= 0) updateContentSwipe(e.getX(index) - swipeStartX);
                return true;
            }
            case MotionEvent.ACTION_POINTER_UP: {
                int actionIndex = e.getActionIndex();
                if (e.getPointerId(actionIndex) == swipePointerId) {
                    int nextIndex = actionIndex == 0 ? 1 : 0;
                    if (nextIndex < e.getPointerCount()) {
                        swipePointerId = e.getPointerId(nextIndex);
                        swipeStartX = e.getX(nextIndex) - swipeDragX;
                    }
                }
                return true;
            }
            case MotionEvent.ACTION_UP: {
                float vx = 0f;
                ViewConfiguration config = ViewConfiguration.get(getContext());
                if (swipeVelocity != null) {
                    swipeVelocity.computeCurrentVelocity(1000, config.getScaledMaximumFlingVelocity());
                    vx = swipeVelocity.getXVelocity(swipePointerId);
                }
                if (shouldCommitContentSwipe(getWidth(), swipeDragX, vx, config.getScaledTouchSlop(), mounter.density)) {
                    commitContentSwipe(vx);
                } else {
                    cancelContentSwipe();
                }
                return true;
            }
            case MotionEvent.ACTION_CANCEL:
                cancelContentSwipe();
                return true;
            default:
                return true;
        }
    }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/StackBox.java', `    @Override
    protected void onDetachedFromWindow() {
        if (backProgress >= 0) backCancelled();
        if (backCancel != null) backCancel.end();
        // As in \`pop()\`: \`end()\` on an animator not running starts and ends it again.
        if (flight != null && transition != null && transition.isRunning()) transition.end();
        if (flight != null) flightEnded(flight.page);
        mounter.dropKept();
        super.onDetachedFromWindow();
    }`, `    @Override
    protected void onDetachedFromWindow() {
        abortContentSwipe();
        if (backProgress >= 0) backCancelled();
        if (backCancel != null) backCancel.end();
        // As in \`pop()\`: \`end()\` on an animator not running starts and ends it again.
        if (flight != null && transition != null && transition.isRunning()) transition.end();
        if (flight != null) flightEnded(flight.page);
        if (transition != null) {
            transition.cancel();
            transition = null;
        }
        mounter.dropKept();
        super.onDetachedFromWindow();
    }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/StackBox.java', `        if (desired.equals(shown)) return;
        // A change through a shader still running ends first: its screens`, `        if (desired.equals(shown)) return;
        abortContentSwipe();
        // A change through a shader still running ends first: its screens`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/StackBox.java', `    private void animate(ScreenBox lower, ScreenBox upper, boolean push, boolean fade, float progress,
                         List<ScreenBox> leaving, boolean started) {
        if (!started) tell(upper, Native.TRANSITION_START, !push);
        float w = getWidth();
        lower.setVisibility(VISIBLE);
        upper.setVisibility(VISIBLE);
        lower.setAlpha(1);
        upper.setAlpha(1);
        // Each screen is drawn into a layer once, then the slide only moves
        // the layers: drawing both pages every frame (their paths, shadows
        // and text) takes the RenderThread longer than a frame.
        slideLayer(lower);
        slideLayer(upper);
        android.animation.ValueAnimator a = android.animation.ValueAnimator.ofFloat(push ? 1 : progress, push ? 0 : 1);
        a.setDuration(push ? 300 : Math.round(300 * (1 - progress)));
        a.setInterpolator(new DecelerateInterpolator(1.5f));
        a.addUpdateListener(x -> place(lower, upper, (float) x.getAnimatedValue(), w, fade));`, `    private void animate(ScreenBox lower, ScreenBox upper, boolean push, boolean fade, float progress,
                         List<ScreenBox> leaving, boolean started) {
        animate(lower, upper, push, fade, progress, leaving, started, push ? 300 : Math.round(300 * (1 - progress)));
    }

    private void animate(ScreenBox lower, ScreenBox upper, boolean push, boolean fade, float progress,
                         List<ScreenBox> leaving, boolean started, int duration) {
        if (!started) tell(upper, Native.TRANSITION_START, !push);
        float w = getWidth();
        lower.setVisibility(VISIBLE);
        upper.setVisibility(VISIBLE);
        lower.setAlpha(1);
        upper.setAlpha(1);
        ensureLowerSized(lower);
        // Each screen is drawn into a layer once, then the slide only moves
        // the layers: drawing both pages every frame (their paths, shadows
        // and text) takes the RenderThread longer than a frame.
        slideLayer(lower);
        slideLayer(upper);
        android.animation.ValueAnimator a = android.animation.ValueAnimator.ofFloat(push ? 1 : progress, push ? 0 : 1);
        a.setDuration(Math.max(0, duration));
        a.setInterpolator(new DecelerateInterpolator(1.5f));
        a.addUpdateListener(x -> {
            place(lower, upper, (float) x.getAnimatedValue(), w, fade);
            invalidate();
        });`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/StackBox.java', `    void backStarted() {
        dragEnded = null;
        if (backCancel != null) backCancel.end();
        if (!canSwipe() || transition != null || navTransition != null || navPending != null) return;
        backProgress = 0;
        ScreenBox lower = shown.get(shown.size() - 2), upper = top();
        gestureUpper = upper;
        gestureLower = lower;
        lower.setVisibility(VISIBLE);
        lower.setAlpha(1);
        // As in \`animate\`: the screens follow the finger as layers.
        slideLayer(lower);
        slideLayer(upper);
        startFlight(upper, lower, 0);
        place(lower, upper, 0, getWidth(), upper.animation == 1);
        tell(upper, Native.TRANSITION_START, true);
    }

    /** Predictive back: the finger moved (\`progress\` 0..1). */
    void backProgressed(float progress) {
        if (backProgress < 0) return;
        backProgress = progress;
        // A fade follows the finger all the way; a slide part of the way, like the system animation.
        boolean fade = gestureUpper.animation == 1;
        place(gestureLower, gestureUpper, fade ? progress : progress * 0.4f, getWidth(), fade);
    }

    /**
     * Predictive back: the gesture was abandoned, or let go without popping this stack (a modal or the app's
     * listener took the press, or the page keeps the user): the page goes back into place.
     */
    void backCancelled() {
        dragEnded = null;
        if (backProgress < 0) return;
        backProgress = -1;
        ScreenBox lower = gestureLower, upper = gestureUpper;
        gestureUpper = gestureLower = null;
        boolean fade = upper.animation == 1;
        if (orphaned != null) {
            // The app already took the page out: it goes on leaving, from
            // where the finger left it, and its heroes with it.
            List<ScreenBox> leaving = orphaned;
            orphaned = null;
            animate(lower, upper, false, fade, placed, leaving, true);
            return;
        }
        List<ScreenBox> none = new ArrayList<>();
        android.animation.ValueAnimator a = android.animation.ValueAnimator.ofFloat(placed, 0);
        a.setDuration(200);
        a.addUpdateListener(x -> place(lower, upper, (float) x.getAnimatedValue(), getWidth(), fade));`, `    void backStarted() {
        abortContentSwipe();
        dragEnded = null;
        if (backCancel != null) backCancel.end();
        if (transition != null) {
            transition.cancel();
            transition = null;
        }
        if (!canSwipe() || transition != null || navTransition != null || navPending != null) return;
        backProgress = 0;
        ScreenBox lower = shown.get(shown.size() - 2), upper = top();
        gestureUpper = upper;
        gestureLower = lower;
        lower.setVisibility(VISIBLE);
        lower.setAlpha(1);
        ensureLowerSized(lower);
        // As in \`animate\`: the screens follow the finger as layers.
        slideLayer(lower);
        slideLayer(upper);
        startFlight(upper, lower, 0);
        place(lower, upper, 0, getWidth(), upper.animation == 1);
        tell(upper, Native.TRANSITION_START, true);
        invalidate();
    }

    /** Predictive back: the finger moved (\`progress\` 0..1). */
    void backProgressed(float progress) {
        if (backProgress < 0) return;
        backProgress = progress;
        // A fade follows the finger all the way; a slide part of the way, like the system animation.
        boolean fade = gestureUpper.animation == 1;
        place(gestureLower, gestureUpper, fade ? progress : progress * 0.4f, getWidth(), fade);
        invalidate();
    }

    /**
     * Predictive back: the gesture was abandoned, or let go without popping this stack (a modal or the app's
     * listener took the press, or the page keeps the user): the page goes back into place.
     */
    void backCancelled() {
        dragEnded = null;
        if (backProgress < 0) return;
        backProgress = -1;
        ScreenBox lower = gestureLower, upper = gestureUpper;
        gestureUpper = gestureLower = null;
        boolean fade = upper.animation == 1;
        if (orphaned != null) {
            // The app already took the page out: it goes on leaving, from
            // where the finger left it, and its heroes with it.
            List<ScreenBox> leaving = orphaned;
            orphaned = null;
            animate(lower, upper, false, fade, placed, leaving, true);
            return;
        }
        List<ScreenBox> none = new ArrayList<>();
        android.animation.ValueAnimator a = android.animation.ValueAnimator.ofFloat(placed, 0);
        a.setDuration(200);
        a.addUpdateListener(x -> {
            place(lower, upper, (float) x.getAnimatedValue(), getWidth(), fade);
            invalidate();
        });`);
}

// xtask embeds its checkout path and reads build products directly from it.
const cache = path.join(output, 'ota-sdk-cache', platform);
const source = path.join(cache, 'source');
const target = path.join(source, 'target');
const dist = path.join(source, 'dist/nsh');
const staging = path.join(target, platform === 'ios' ? 'ios-embed' : 'android');
const marker = '.yuri-ota-sdk-source';
if (platform === 'android') {
  const decor = 'crates/nsh-platform-android/java/com/longbridge/nsh/Decor.java';
  edit(decor, '        drawOuterShadows(canvas, b);', `        drawOuterShadows(canvas, b);
        // Retain a theme tint for contrast. OriginOS L4 menus use their own optical frosting.
        int fill = this.fill;
        if (androidGlass != null && androidGlass.suppressesFill()) fill = 0;
        else if (androidGlass != null && androidGlass.active) fill = (fill & 0x00ffffff) | ((Color.alpha(fill) / androidGlass.provider.fillDivisor) << 24);`);
}
const sourceHash = createHash('sha256').update(JSON.stringify([version, nshRevision, archiveHash, patches])).digest('hex');
if (command === '--source-hash') {
  console.log(sourceHash);
  process.exit(0);
}
if (command === '--verify-source') {
  const work = mkdtempSync(path.join(tmpdir(), 'nsh-ota-sdk-recipe-'));
  try {
    extractPatchedSource(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`Applied ${patches.length} patches to NSH ${nshRevision}`);
  process.exit(0);
}
const lock = path.join(cache, 'build.lock');
mkdirSync(cache, { recursive: true });
try {
  mkdirSync(lock);
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  throw new Error(`The ${platform} OTA SDK build workspace is locked: ${lock}`, { cause: error });
}

let work;
let destination;
try {
  work = mkdtempSync(path.join(output, 'ota-sdk-'));
  prepareSource(work);
  rmSync(dist, { recursive: true, force: true });
  rmSync(staging, { recursive: true, force: true });
  const args = platform === 'ios'
    ? ['xtask', 'ios-embed', '--no-catalyst', '--no-dev']
    : ['xtask', 'android-embed', '--no-dev', '--abi', 'arm64-v8a'];
  execFileSync('cargo', args, {
    cwd: source,
    env: { ...process.env, CARGO_TARGET_DIR: target, CARGO_INCREMENTAL: process.env.CARGO_INCREMENTAL ?? '0' },
    stdio: 'inherit',
  });
  writeFileSync(path.join(dist, `yuri-ota-sdk-${platform}`), `${version}\n${sourceHash}\n`);
  destination = path.join(output, `ota-sdk-${platform}-${path.basename(work)}`);
  renameSync(dist, destination);
} finally {
  try {
    if (work) rmSync(work, { recursive: true, force: true });
    rmSync(dist, { recursive: true, force: true });
    rmSync(staging, { recursive: true, force: true });
  } finally {
    rmdirSync(lock);
  }
}
console.log(destination);

function prepareSource(work) {
  try {
    if (readFileSync(path.join(source, marker), 'utf8') === sourceHash) return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const checkout = extractPatchedSource(work);
  writeFileSync(path.join(checkout, marker), sourceHash);
  rmSync(source, { recursive: true, force: true });
  renameSync(checkout, source);
}

function extractPatchedSource(work) {
  const archive = path.join(work, 'source.tar.gz');
  const checkout = path.join(work, `nsh-${nshRevision}`);
  const options = { cwd: work, stdio: 'inherit' };
  execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', `https://codeload.github.com/longbridge/nsh/tar.gz/${nshRevision}`, '--output', archive], options);
  if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== archiveHash) {
    throw new Error(`Unexpected NSH ${version} source archive`);
  }
  execFileSync('tar', ['-xzf', archive], options);
  for (const { file, before, after } of patches) {
    const target = path.join(checkout, file);
    if (before === null) {
      writeFileSync(target, after, { flag: 'wx' });
      continue;
    }
    const text = readFileSync(target, 'utf8');
    const matches = text.split(before).length - 1;
    if (matches !== 1) throw new Error(`NSH ${version} expected one patch anchor in ${file}, found ${matches}: ${JSON.stringify(before.slice(0, 160))}`);
    writeFileSync(target, text.replace(before, () => after));
  }
  return checkout;
}
