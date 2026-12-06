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
const abis = recipeOnly ? [] : args;
if (!['ios', 'android'].includes(platform) || (recipeOnly ? args.length > 1 : platform === 'ios' && abis.length)) {
  throw new Error('Usage: node build-ota-sdk.mjs ios|android [android ABI ...] | --source-hash [ios|android] | --verify-source [ios|android]');
}
const output = fileURLToPath(new URL('../.nsh/', import.meta.url));
const archiveHash = 'f708f2a201a271a49383f152352bddc3c6c0b7ed783c00d2d9a6c26368ddde52';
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
            self.anchored_end = f32::NAN;
            self.dirty = true;
        }`, `        if threshold != self.follow_end {
            let enabling = self.follow_end.is_none() && threshold.is_some();
            self.follow_end = threshold;
            self.anchored_end = if enabling && !self.inverted && self.viewport > 0.0 {
                self.own_end()
            } else {
                f32::NAN
            };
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

if (platform === 'ios') {
  edit('crates/nsh-platform-ios/src/embed.rs', `        let bundle = read.map_err(|err| format!("cannot read bundle {}: {err}", path.display()))?;
        app.view.set_asset_base(
            path.parent()
                .map(|dir| AssetBase::Directory(dir.join("assets"))),
        );
        app.view.load(bundle);`, `        let bundle = read.map_err(|err| format!("cannot read bundle {}: {err}", path.display()))?;
        let directory = path.parent();
        if let Some(resources) = directory.filter(|dir| crate::in_app_bundle(path) && dir.join("assets/nsh-updater.json").is_file()) {
            let support = SurfaceOptions::default().support_dir;
            let launch = nsh_engine::updates::launch(bundle, resources, support.as_deref());
            app.view.set_asset_base(Some(AssetBase::Directory(launch.assets)));
            app.view.load(launch.bundle);
        } else {
            app.view.set_asset_base(directory.map(|dir| AssetBase::Directory(dir.join("assets"))));
            app.view.load(bundle);
        }`);
} else {
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/NshView.java', '    boolean loadAssetBundle(String dir, boolean packages)', '    public boolean loadAssetBundle(String dir, boolean packages)');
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
  // A backdrop re-records everything behind the view and blurs its whole area on every frame, so Android never mounts one.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', 'decor.setBackdrop(v, fx.backdrop.blur);', 'decor.setBackdrop(v, 0);');
  // Continuous corners force Box.drawInCorners() multi-pass corner clipping instead of hardware ViewOutlineProvider; disable on Android while keeping ByteBuffer reads intact.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', 'decor.continuous = continuous;', 'decor.continuous = false;');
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
  edit('crates/nsh-core/src/core/list.rs', `        let (start, end) = self.urgent_span(at);
        let new = binds.len();
        for slot in 0..self.slots.len() {
            let s = self.slots[slot];
            let Some(i) = s.index else { continue };
            if s.requested == Some(i) {
                continue;
            }
            if !self.paced
                || sticky == Some(i)
                || before == Some(i)
                || kept.contains(&i)
                || self.item_overlaps(i, start, end)
            {
                self.slots[slot].requested = Some(i);
                self.slots[slot].stale = false;
                binds.push((slot as u32, i));
            }
        }`, `        let (start, end) = self.urgent_span(at);
        let new = binds.len();
        let mut urgent_ahead: Vec<(f32, usize, u32)> = Vec::new();
        for slot in 0..self.slots.len() {
            let s = self.slots[slot];
            let Some(i) = s.index else { continue };
            if s.requested == Some(i) {
                continue;
            }
            let in_viewport = self.item_overlaps(i, at, at + self.viewport);
            if !self.paced
                || sticky == Some(i)
                || before == Some(i)
                || kept.contains(&i)
                || in_viewport
            {
                self.slots[slot].requested = Some(i);
                self.slots[slot].stale = false;
                binds.push((slot as u32, i));
            } else if self.item_overlaps(i, start, end) {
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
    }`,
    `    /** Room below the content (keyboard avoidance), under \`contentInset\`. */
    void setContentPaddingBottom(int px) {
        keyboardPadding = px;
        scroller.setPadding(insetLeft, insetTop, insetRight, insetBottom + keyboardPadding + sheetPadding);
    }

    /** Extra bottom scroll room when inside a detent bottom sheet clipped below the screen edge. */
    void setSheetPaddingBottom(int px) {
        int next = Math.max(0, px);
        if (sheetPadding == next) return;
        boolean shrank = next < sheetPadding;
        sheetPadding = next;
        scroller.setPadding(insetLeft, insetTop, insetRight, insetBottom + keyboardPadding + sheetPadding);
        if (shrank && !horizontal && !(scroller instanceof ZScroll)) {
            int maxY = Math.max(0, content.getHeight() + scroller.getPaddingTop() + scroller.getPaddingBottom() - scroller.getHeight());
            if (scroller.getScrollY() > maxY) {
                scroller.scrollTo(scroller.getScrollX(), maxY);
            }
        }
    }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java',
    '        scroller.setOverScrollMode(bounces ? OVER_SCROLL_IF_CONTENT_SCROLLS : OVER_SCROLL_NEVER);\n        scroller.setPadding(insetLeft, insetTop, insetRight, insetBottom + keyboardPadding);',
    '        scroller.setOverScrollMode(bounces ? OVER_SCROLL_IF_CONTENT_SCROLLS : OVER_SCROLL_NEVER);\n        scroller.setPadding(insetLeft, insetTop, insetRight, insetBottom + keyboardPadding + sheetPadding);');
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
    `        @Override
        public boolean onInterceptTouchEvent(MotionEvent e) {
            return enabled && !jsBlocked && !gateBlocked && super.onInterceptTouchEvent(e);
        }

        @SuppressLint("ClickableViewAccessibility")
        @Override
        public boolean onTouchEvent(MotionEvent e) {
            if (!enabled || jsBlocked || gateBlocked) return false;
            boolean up = beforeTouch(e);
            boolean handled = super.onTouchEvent(e);
            if (up) released();
            return handled;
        }

        @Override
        public void fling(int velocity) {
            if (ScrollBox.this.fling(velocity) || getChildCount() == 0) return;
            int height = getHeight() - getPaddingBottom() - getPaddingTop();`,
    `        @Override
        public boolean onInterceptTouchEvent(MotionEvent e) {
            if (e.getActionMasked() == MotionEvent.ACTION_DOWN) mounter.syncSheetScrollInset(ScrollBox.this);
            return enabled && !jsBlocked && !gateBlocked && super.onInterceptTouchEvent(e);
        }

        @SuppressLint("ClickableViewAccessibility")
        @Override
        public boolean onTouchEvent(MotionEvent e) {
            if (!enabled || jsBlocked || gateBlocked) return false;
            // When the scroll view took DOWN itself, Android skips interception on MOVE.
            // Start its drag after slop even if the sheet consumes the entire first delta.
            if (sheet != null && owning && !sheetScrollStarted && e.getActionMasked() == MotionEvent.ACTION_MOVE) {
                sheetScrollStarted = super.onInterceptTouchEvent(e);
            }
            boolean up = beforeTouch(e);
            boolean handled = super.onTouchEvent(e);
            if (up) released();
            return handled;
        }

        @Override
        public void fling(int velocity) {
            if (ScrollBox.this.fling(velocity) || getChildCount() == 0) return;
            int height = getHeight() - getPaddingBottom() - getPaddingTop();`);
  // Forward the existing sheet handoff flag on Android only for panels with movable detents.
  edit('crates/nsh-base/src/sheet.rs', '                .pan_scroll_handoff(draggable)',
    '                .pan_scroll_handoff(move || if cfg!(target_os = "android") { detents.draggable() } else { draggable() })');
  edit('crates/nsh-platform-android/src/encode.rs', '    e.int(p.key_parent.map_or(-1, |parent| parent as i32));',
    '    e.int(p.key_parent.map_or(-1, |parent| parent as i32));\n    e.bool(p.pan_scroll_handoff);');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', '        int keyParent = b.getInt();',
    '        int keyParent = b.getInt();\n        boolean sheetScrollHandoff = b.getInt() != 0;');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', '            box.pointerEvents = pointerEvents;',
    '            box.pointerEvents = pointerEvents;\n            box.sheetScrollHandoff = sheetScrollHandoff;');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Box.java', '    int panAxis;',
    '    int panAxis;\n    boolean sheetScrollHandoff;\n\n    boolean acceptsSheetScroll() { return sheetScrollHandoff && panAxis == 2 && pannable(); }');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java', `    private final class VScroll extends ScrollView {
        /** Its flings ({@link Glide}). */`, `    private final class VScroll extends ScrollView {
        // Keep the scroll view as the touch target. Its native pre-scroll spends only the
        // part of the delta that belongs to the sheet, so reversing direction needs no new touch.
        private Box sheet;
        private float sheetStartY, sheetOffsetY, sheetDownX, sheetDownY, sheetVelocity;
        private boolean sheetScrollStarted, sheetMoved, sheetTookTail;

        private Box findSheet() {
            for (ViewParent parent = ScrollBox.this.getParent(); parent instanceof View; parent = parent.getParent()) {
                if (parent instanceof ScrollBox) return null;
                if (parent instanceof Box && ((Box) parent).acceptsSheetScroll()) return (Box) parent;
            }
            return null;
        }

        private void startSheetTouch(MotionEvent event) {
            sheet = enabled && !jsBlocked && !gateBlocked ? findSheet() : null;
            sheetDownX = event.getRawX();
            sheetDownY = event.getRawY();
            sheetScrollStarted = sheetMoved = sheetTookTail = false;
            sheetVelocity = 0;
        }

        private void endSheetTouch(boolean cancelled) {
            Box panel = sheet;
            sheet = null;
            if (sheetMoved && panel != null && panel.isAttachedToWindow()) {
                mounter.pan(panel.nodeId(), cancelled ? 3 : 2, 0,
                        (sheetOffsetY - sheetStartY) / mounter.density, 0, sheetVelocity,
                        panel, sheetDownX, sheetDownY);
            }
        }

        @Override
        public boolean dispatchNestedPreScroll(int dx, int dy, int[] consumed, int[] offsetInWindow) {
            Box panel = sheet;
            if (panel != null && offsetInWindow != null) offsetInWindow[0] = offsetInWindow[1] = 0;
            if (panel == null || !owning || dy == 0 || consumed == null || !panel.acceptsSheetScroll()) {
                return super.dispatchNestedPreScroll(dx, dy, consumed, offsetInWindow);
            }
            float before = panel.getTranslationY();
            int upRoom = Math.max(0, Math.round(before));
            // Up expands the sheet first. Down spends the scroll offset first, then moves the sheet.
            int take = dy > 0 ? Math.min(dy, upRoom) : Math.min(0, dy + Math.max(0, getScrollY()));
            sheetTookTail = take != 0 && (dy < 0 || take == dy);
            if (take == 0) return super.dispatchNestedPreScroll(dx, dy, consumed, offsetInWindow);
            if (!sheetMoved) sheetStartY = before;
            sheetOffsetY = Math.max(0, Math.min(panel.getHeight(), before - take));
            mounter.pan(panel.nodeId(), sheetMoved ? 1 : 0, 0,
                    (sheetOffsetY - sheetStartY) / mounter.density, 0, 0, panel, sheetDownX, sheetDownY);
            sheetMoved = true;
            consumed[0] = 0;
            consumed[1] = take;
            if (offsetInWindow != null) {
                offsetInWindow[1] = Math.round(panel.getTranslationY()) - Math.round(before);
            }
            return true;
        }

        @Override
        public boolean dispatchNestedPreFling(float velocityX, float velocityY) {
            if (sheet != null && sheetMoved && sheetTookTail) {
                sheetVelocity = -velocityY / mounter.density;
                return true;
            }
            return super.dispatchNestedPreFling(velocityX, velocityY);
        }

        /** Its flings ({@link Glide}). */`);
  const sheetIntercept = '            if (e.getActionMasked() == MotionEvent.ACTION_DOWN) mounter.syncSheetScrollInset(ScrollBox.this);';
  const scrollHandoff = `            // Handed over: the platform scroll view would start its own drag on this move and ask the
            // views around not to intercept again, so it ends its touch here.
            MotionEvent cancel = MotionEvent.obtain(e);
            cancel.setAction(MotionEvent.ACTION_CANCEL);
            super.dispatchTouchEvent(cancel);
            cancel.recycle();
            return false;
        }

        @Override
        public boolean onInterceptTouchEvent(MotionEvent e) {
${sheetIntercept}`;
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java', `            if (!claim(this, e)) return super.dispatchTouchEvent(e);
${scrollHandoff}`, `            int action = e.getActionMasked();
            if (action == MotionEvent.ACTION_DOWN) startSheetTouch(e);
            if (!claim(this, e)) {
                boolean handled = super.dispatchTouchEvent(e);
                if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                    endSheetTouch(action == MotionEvent.ACTION_CANCEL);
                }
                return handled;
            }
            endSheetTouch(true);
${scrollHandoff}`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java', `                if (owning) {`, `                // The sheet and this vertical scroll view split deltas inside pre-scroll.
                boolean sharesSheet = scroller instanceof VScroll && ((VScroll) scroller).sheet != null;
                if (owning) {`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java', '                    if (along != 0 && !more && aroundTakes(mx, my)) {',
    '                    if (!sharesSheet && along != 0 && !more && aroundTakes(mx, my)) {');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java', '                if (!scrolls(dx, dy) && aroundTakes(dx, dy)) {',
    '                if (!(sharesSheet && Math.abs(dy) > Math.abs(dx)) && !scrolls(dx, dy) && aroundTakes(dx, dy)) {');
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
    let detents = Detents::new(&props, cx, motion);`,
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
    let detents = Detents::new(&props, cx, motion, ignore_host_keyboard);`);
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
    fn new(props: &SheetProps, cx: Scope<SheetEvent>, motion: SheetMotion) -> Self {`,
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
  // Do not force-draw the hidden lower ScreenBox on every frame: with a deep Home tab hierarchy (~3,800 views),
  // drawing the covered screen at alpha 0 forces HWUI to sync all of its RenderNodes on every single chat/IME frame.
  // Use GONE for settled non-top screens so ViewGroup skips them completely until pop/back transition restores VISIBLE.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/StackBox.java', `    @Override
    protected void dispatchDraw(Canvas canvas) {
        super.dispatchDraw(canvas);
        if (shown.size() < 2 || !canvas.isHardwareAccelerated()) return;
        ScreenBox below = shown.get(shown.size() - 2);
        if (below.getVisibility() == INVISIBLE && below.getAlpha() == 0 && below.getParent() == this) {
            drawChild(canvas, below, getDrawingTime());
        }
    }`, `    @Override
    protected void dispatchDraw(Canvas canvas) {
        super.dispatchDraw(canvas);
    }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/StackBox.java',
    '            s.setVisibility(top ? VISIBLE : INVISIBLE);',
    '            s.setVisibility(top ? VISIBLE : GONE);');
  // Pause infinite keyframe ValueAnimators while the target view is off-screen, GONE/INVISIBLE, or laid out to 0x0
  // so hidden screens and display:none subtrees never wake Choreographer VSync.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `        a.addUpdateListener(animation -> {
            Effects.keyframes(kind, (float) animation.getAnimatedValue(), v.getHeight(), easing, motion);
            Dynamic d = statics.get(id);
            if (d != null) applyDynamic(v, d);
        });
        keyframeAnimators.put(id, a);
        a.start();
    }`, `        a.addUpdateListener(animation -> {
            if (!v.isShown() || v.getWidth() <= 0 || v.getHeight() <= 0) {
                if (a.getRepeatCount() == ValueAnimator.INFINITE && !a.isPaused()) a.pause();
                return;
            }
            Effects.keyframes(kind, (float) animation.getAnimatedValue(), v.getHeight(), easing, motion);
            Dynamic d = statics.get(id);
            if (d != null) applyDynamic(v, d);
        });
        keyframeAnimators.put(id, a);
        a.start();
        if (fx.iterations < 0 && (!v.isShown() || v.getWidth() <= 0 || v.getHeight() <= 0)) a.pause();
    }

    void syncKeyframeVisibility(int id, View v, boolean visible) {
        ValueAnimator a = keyframeAnimators.get(id);
        if (a == null || a.getRepeatCount() != ValueAnimator.INFINITE) return;
        boolean active = visible && v.isShown() && v.getWidth() > 0 && v.getHeight() > 0;
        if (active) {
            if (a.isPaused()) a.resume();
        } else if (!a.isPaused()) {
            a.pause();
        }
    }`);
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
        mounter.syncKeyframeVisibility(id, this, !collapse && isShown());
    }

    @Override
    public void onVisibilityAggregated(boolean isVisible) {
        super.onVisibilityAggregated(isVisible);
        mounter.syncKeyframeVisibility(id, this, isVisible);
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
                }`, `                @Override
                public void onAnimationEnd(Animator animation) {
                    if (f.mover == animation) {
                        f.mover = null;
                        if (v instanceof Box) ((Box) v).syncCollapsed();
                    }
                }`);
  // Avoid per-frame Skia CPU mask rasterization and texture upload for uniform-width rounded borders
  // whose side colors differ (e.g. androidFloatingSurface top/bottom highlight): stroke the uniform
  // round-rect with hardware paths clipped to simple rectangles instead of filling an EVEN_ODD ring path.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Decor.java', `    boolean uniformBorder() {
        for (int i = 1; i < 4; i++) {
            if (borderWidths[i] != borderWidths[0] || borderColors[i] != borderColors[0]) return false;
        }
        return true;
    }`, `    boolean uniformBorder() {
        for (int i = 1; i < 4; i++) {
            if (borderWidths[i] != borderWidths[0] || borderColors[i] != borderColors[0]) return false;
        }
        return true;
    }

    private boolean uniformBorderWidth() {
        float w = borderWidths[0];
        return w > 0 && borderWidths[1] == w && borderWidths[2] == w && borderWidths[3] == w;
    }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Decor.java', `        // Sides differ: fill the ring between the outer and inner edges, each
        // color within its sides' parts of the box.
        ring(b);`, `        // Fast path for uniform-width solid borders with differing top/bottom colors (e.g. subtle top/bottom edge):
        // stroke the round-rect with disjoint rectangular clips so HWUI uses the GPU RRect shader instead of
        // CPU-rasterizing an EVEN_ODD ring path and uploading a bitmap mask every frame.
        if (borderStyle == 0 && uniformBorderWidth() && uniformRadius() && borderColors[1] == borderColors[3]) {
            float w = borderWidths[0];
            float inset = w / 2f;
            float r = Math.max(0f, fit(b)[0] - inset);
            rect.set(b.left + inset, b.top + inset, b.right - inset, b.bottom - inset);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(w);
            int baseColor = borderColors[1];
            float band = Math.max(w * 2f, Math.min(r, b.height() * 0.35f));
            float topCut = borderColors[0] != baseColor ? b.top + band : b.top;
            float bottomCut = borderColors[2] != baseColor ? b.bottom - band : b.bottom;
            if (topCut > bottomCut) {
                float mid = (b.top + b.bottom) * 0.5f;
                topCut = mid;
                bottomCut = mid;
            }
            if (Color.alpha(baseColor) > 0 && bottomCut > topCut) {
                canvas.save();
                canvas.clipRect(b.left, topCut, b.right, bottomCut);
                paint.setColor(baseColor);
                canvas.drawRoundRect(rect, r, r, paint);
                canvas.restore();
            }
            if (borderColors[0] != baseColor && Color.alpha(borderColors[0]) > 0) {
                canvas.save();
                canvas.clipRect(b.left, b.top, b.right, topCut);
                paint.setColor(borderColors[0]);
                canvas.drawRoundRect(rect, r, r, paint);
                canvas.restore();
            }
            if (borderColors[2] != baseColor && Color.alpha(borderColors[2]) > 0) {
                canvas.save();
                canvas.clipRect(b.left, bottomCut, b.right, b.bottom);
                paint.setColor(borderColors[2]);
                canvas.drawRoundRect(rect, r, r, paint);
                canvas.restore();
            }
            return;
        }
        // Sides differ: fill the ring between the outer and inner edges, each
        // color within its sides' parts of the box.
        ring(b);`);
  // Use drawRect / drawRoundRect for uniform-radius gradients too so HWUI avoids generic path masks.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Decor.java', `        Path box = shape(b, 0, path);
        for (int i = gradients.length - 1; i >= 0; i--) {
            paint.setShader(shader(gradients[i], b));
            paint.setColor(0xff000000);
            canvas.drawPath(box, paint);
            paint.setShader(null);
        }`, `        boolean simple = uniformRadius();
        float r = simple ? fit(b)[0] : 0f;
        Path box = simple ? null : shape(b, 0, path);
        if (simple && r > 0f) rect.set(b);
        for (int i = gradients.length - 1; i >= 0; i--) {
            paint.setShader(shader(gradients[i], b));
            paint.setColor(0xff000000);
            if (simple) {
                if (r <= 0f) canvas.drawRect(b, paint);
                else canvas.drawRoundRect(rect, r, r, paint);
            } else {
                canvas.drawPath(box, paint);
            }
            paint.setShader(null);
        }`);
  // Use drawRoundRect for plain uniform-radius fills and uniform solid borders so Skia avoids generic path tessellation.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Decor.java', `        if (Color.alpha(fill) > 0) {
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(fill);
            canvas.drawPath(shape(b, 0, path), paint);
        }`, `        if (Color.alpha(fill) > 0) {
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(fill);
            if (uniformRadius()) {
                float r = fit(b)[0];
                if (r <= 0f) canvas.drawRect(b, paint);
                else {
                    rect.set(b);
                    canvas.drawRoundRect(rect, r, r, paint);
                }
            } else {
                canvas.drawPath(shape(b, 0, path), paint);
            }
        }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Decor.java', `            canvas.drawPath(shape(b, w / 2, path), paint);`, `            if (borderStyle == 0 && uniformRadius()) {
                float inset = w / 2f;
                float r = Math.max(0f, fit(b)[0] - inset);
                rect.set(b.left + inset, b.top + inset, b.right - inset, b.bottom - inset);
                if (r <= 0f) canvas.drawRect(rect, paint);
                else canvas.drawRoundRect(rect, r, r, paint);
            } else {
                canvas.drawPath(shape(b, w / 2, path), paint);
            }`);
  // Allow single-gradient leaves (e.g. scrims and equalizer bars) to apply alpha directly without an offscreen saveLayer.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Decor.java', `    boolean hasSingleDecoration() {
        if (gradients.length > 0 || backdrop != null || masks.length > 0 || boxShadows.length > 0 || outlineWidth > 0) {
            return false;
        }
        if (Color.alpha(fill) > 0 && hasBorder()) return false;
        return !hasBorder() || uniformBorder();
    }`, `    boolean hasSingleDecoration() {
        if (backdrop != null || masks.length > 0 || boxShadows.length > 0 || outlineWidth > 0) {
            return false;
        }
        boolean hasFill = Color.alpha(fill) > 0;
        boolean border = hasBorder();
        int parts = (hasFill ? 1 : 0) + (border ? 1 : 0) + gradients.length;
        if (parts > 1) return false;
        return !border || uniformBorder();
    }`);
  // Avoid offscreen saveLayer on translucent plain TextBox and undecorated Box wrappers with disjoint non-overlapping children.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/TextBox.java', `    @Override
    public boolean hasOverlappingRendering() {
        return !decor.hasOuterShadows();
    }`, `    @Override
    public boolean hasOverlappingRendering() {
        if (decor.hasOuterShadows()) return false;
        if (!decor.hasAnyDecoration() && getForeground() == null && selStart < 0 && areaStart < 0 && !colored && !transitioning) {
            return false;
        }
        return true;
    }`);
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
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Box.java', `        setBackground(decor);
        setWillNotDraw(false);
    }`, `        setBackground(decor);
        setWillNotDraw(true);
    }

    void syncWillNotDraw() {
        boolean needsDraw = shader
                || decor.hasAnyDecoration()
                || getForeground() != null
                || (getBackground() != null && getBackground() != decor);
        if (willNotDraw() == needsDraw) setWillNotDraw(!needsDraw);
    }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Box.java',
    '        shaderInputs = on ? inputs : 0;\n        shaderOverflow = Math.round(Math.max(0, overflow) * mounter.density);',
    '        shaderInputs = on ? inputs : 0;\n        shaderOverflow = Math.round(Math.max(0, overflow) * mounter.density);\n        syncWillNotDraw();');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java',
    '        if (v instanceof Box) {\n            ((Box) v).clip = overflow;\n            ((Box) v).updateClip();\n        }',
    '        if (v instanceof Box) {\n            ((Box) v).clip = overflow;\n            ((Box) v).updateClip();\n            ((Box) v).syncWillNotDraw();\n        }');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `        if (decor != null && (decor.fill != d.background || !java.util.Arrays.equals(decor.borderColors, d.borderColors))) {
            decor.fill = d.background;
            System.arraycopy(d.borderColors, 0, decor.borderColors, 0, 4);
            v.invalidate();
            filled(v);
        }`, `        if (decor != null && (decor.fill != d.background || !java.util.Arrays.equals(decor.borderColors, d.borderColors))) {
            decor.fill = d.background;
            System.arraycopy(d.borderColors, 0, decor.borderColors, 0, 4);
            if (v instanceof Box) ((Box) v).syncWillNotDraw();
            v.invalidate();
            filled(v);
        }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `        if (f.rippleForeground) {
            v.setForeground(ripple);
        } else {
            v.setBackground(new android.graphics.drawable.LayerDrawable(new android.graphics.drawable.Drawable[] {decor, ripple}));
        }`, `        if (f.rippleForeground) {
            v.setForeground(ripple);
        } else {
            v.setBackground(new android.graphics.drawable.LayerDrawable(new android.graphics.drawable.Drawable[] {decor, ripple}));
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
                    v.invalidate();
                    filled(v);
                }`, `                if (decor != null && decor.fill != color) {
                    decor.fill = color;
                    if (v instanceof Box) ((Box) v).syncWillNotDraw();
                    v.invalidate();
                    filled(v);
                }`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', `                if (decor != null && (decor.borderColors[0] != color || decor.borderColors[1] != color
                        || decor.borderColors[2] != color || decor.borderColors[3] != color)) {
                    java.util.Arrays.fill(decor.borderColors, color);
                    v.invalidate();
                }`, `                if (decor != null && (decor.borderColors[0] != color || decor.borderColors[1] != color
                        || decor.borderColors[2] != color || decor.borderColors[3] != color)) {
                    java.util.Arrays.fill(decor.borderColors, color);
                    if (v instanceof Box) ((Box) v).syncWillNotDraw();
                    v.invalidate();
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
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/StackBox.java', `import android.graphics.Canvas;
import android.graphics.ColorFilter;`, `import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;`);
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
    private final Paint swipeScrimPaint = new Paint();
    private final Paint swipeEdgePaint = new Paint();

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
        lower.setLayerType(LAYER_TYPE_HARDWARE, null);
        upper.setLayerType(LAYER_TYPE_HARDWARE, null);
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
        animate(lower, upper, false, false, progress, leaving, duration);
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
    protected void onDetachedFromWindow() {
        abortContentSwipe();
        if (transition != null) {
            transition.cancel();
            transition = null;
        }
        super.onDetachedFromWindow();
    }

    @Override
    protected boolean drawChild(Canvas canvas, View child, long drawingTime) {
        int w = getWidth();
        if (w > 0 && getChildCount() >= 2 && child == getChildAt(getChildCount() - 1)) {
            float edge = child.getTranslationX();
            if (edge > 0.5f && edge < w) {
                float remaining = 1f - Math.max(0f, Math.min(1f, edge / w));
                int scrimAlpha = Math.round(0x22 * remaining);
                if (scrimAlpha > 0) {
                    swipeScrimPaint.setColor(Color.argb(scrimAlpha, 0, 0, 0));
                    canvas.drawRect(0, 0, edge, getHeight(), swipeScrimPaint);
                }
                int edgeAlpha = Math.round(0x24 * remaining);
                if (edgeAlpha > 0) {
                    float stroke = Math.max(1f, mounter.density);
                    swipeEdgePaint.setColor(Color.argb(edgeAlpha, 0, 0, 0));
                    canvas.drawRect(Math.max(0f, edge - stroke), 0, edge, getHeight(), swipeEdgePaint);
                }
            }
        }
        return super.drawChild(canvas, child, drawingTime);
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
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/StackBox.java', `        if (desired.equals(shown)) return;
        // A change through a shader still running ends first: its screens`, `        if (desired.equals(shown)) return;
        abortContentSwipe();
        // A change through a shader still running ends first: its screens`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/StackBox.java', `    private void animate(ScreenBox lower, ScreenBox upper, boolean push, boolean fade, float progress,
                         List<ScreenBox> leaving) {
        float w = getWidth();
        lower.setVisibility(VISIBLE);
        upper.setVisibility(VISIBLE);
        lower.setAlpha(1);
        upper.setAlpha(1);
        // Each screen is drawn into a layer once, then the slide only moves
        // the layers: drawing both pages every frame (their paths, shadows
        // and text) takes the RenderThread longer than a frame.
        lower.setLayerType(LAYER_TYPE_HARDWARE, null);
        upper.setLayerType(LAYER_TYPE_HARDWARE, null);
        android.animation.ValueAnimator a = android.animation.ValueAnimator.ofFloat(push ? 1 : progress, push ? 0 : 1);
        a.setDuration(push ? 300 : Math.round(300 * (1 - progress)));
        a.setInterpolator(new DecelerateInterpolator(1.5f));
        a.addUpdateListener(x -> place(lower, upper, (float) x.getAnimatedValue(), w, fade));`, `    private void animate(ScreenBox lower, ScreenBox upper, boolean push, boolean fade, float progress,
                         List<ScreenBox> leaving) {
        animate(lower, upper, push, fade, progress, leaving, push ? 300 : Math.round(300 * (1 - progress)));
    }

    private void animate(ScreenBox lower, ScreenBox upper, boolean push, boolean fade, float progress,
                         List<ScreenBox> leaving, int duration) {
        float w = getWidth();
        lower.setVisibility(VISIBLE);
        upper.setVisibility(VISIBLE);
        lower.setAlpha(1);
        upper.setAlpha(1);
        ensureLowerSized(lower);
        // Each screen is drawn into a layer once, then the slide only moves
        // the layers: drawing both pages every frame (their paths, shadows
        // and text) takes the RenderThread longer than a frame.
        lower.setLayerType(LAYER_TYPE_HARDWARE, null);
        upper.setLayerType(LAYER_TYPE_HARDWARE, null);
        android.animation.ValueAnimator a = android.animation.ValueAnimator.ofFloat(push ? 1 : progress, push ? 0 : 1);
        a.setDuration(Math.max(0, duration));
        a.setInterpolator(new DecelerateInterpolator(1.5f));
        a.addUpdateListener(x -> {
            place(lower, upper, (float) x.getAnimatedValue(), w, fade);
            invalidate();
        });`);
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/StackBox.java', `    /** Predictive back: the gesture started. */
    void backStarted() {
        if (!canSwipe() || transition != null || navTransition != null || navPending != null) return;
        backProgress = 0;
        ScreenBox lower = shown.get(shown.size() - 2);
        lower.setVisibility(VISIBLE);
        lower.setAlpha(1);
        // As in \`animate\`: the screens follow the finger as layers.
        lower.setLayerType(LAYER_TYPE_HARDWARE, null);
        top().setLayerType(LAYER_TYPE_HARDWARE, null);
        place(lower, top(), 0, getWidth(), false);
    }

    /** Predictive back: the finger moved (\`progress\` 0..1). */
    void backProgressed(float progress) {
        if (backProgress < 0) return;
        backProgress = progress;
        // Follow the finger part of the way, like the system animation.
        place(shown.get(shown.size() - 2), top(), progress * 0.4f, getWidth(), false);
    }

    /** Predictive back: the gesture was abandoned. */
    void backCancelled() {
        if (backProgress < 0) return;
        backProgress = -1;
        List<ScreenBox> none = new ArrayList<>();
        ScreenBox lower = shown.get(shown.size() - 2), upper = top();
        android.animation.ValueAnimator a = android.animation.ValueAnimator.ofFloat(upper.getTranslationX() / Math.max(1, getWidth()), 0);
        a.setDuration(200);
        a.addUpdateListener(x -> place(lower, upper, (float) x.getAnimatedValue(), getWidth(), false));
        a.addListener(new AnimatorListenerAdapter() {
            @Override
            public void onAnimationEnd(Animator animation) {
                settle(none);
            }
        });
        a.start();
    }`, `    /** Predictive back: the gesture started. */
    void backStarted() {
        abortContentSwipe();
        if (transition != null) {
            transition.cancel();
            transition = null;
        }
        if (!canSwipe() || transition != null || navTransition != null || navPending != null) return;
        backProgress = 0;
        ScreenBox lower = shown.get(shown.size() - 2);
        lower.setVisibility(VISIBLE);
        lower.setAlpha(1);
        ensureLowerSized(lower);
        // As in \`animate\`: the screens follow the finger as layers.
        lower.setLayerType(LAYER_TYPE_HARDWARE, null);
        top().setLayerType(LAYER_TYPE_HARDWARE, null);
        place(lower, top(), 0, getWidth(), false);
        invalidate();
    }

    /** Predictive back: the finger moved (\`progress\` 0..1). */
    void backProgressed(float progress) {
        if (backProgress < 0) return;
        backProgress = progress;
        // Follow the finger part of the way, like the system animation.
        place(shown.get(shown.size() - 2), top(), progress * 0.4f, getWidth(), false);
        invalidate();
    }

    /** Predictive back: the gesture was abandoned. */
    void backCancelled() {
        if (backProgress < 0) return;
        backProgress = -1;
        ScreenBox upper = top();
        float progress = upper != null ? upper.getTranslationX() / Math.max(1, getWidth()) : 0f;
        cancelContentSwipeFrom(progress);
    }`);
}

// xtask embeds its checkout path and reads build products directly from it.
const cache = path.join(output, 'ota-sdk-cache', platform);
const source = path.join(cache, 'source');
const target = path.join(source, 'target');
const dist = path.join(source, 'dist/nsh');
const staging = path.join(target, platform === 'ios' ? 'ios-embed' : 'android');
const marker = '.yuri-ota-sdk-source';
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
    : ['xtask', 'android-embed', '--no-dev', ...abis.flatMap(abi => ['--abi', abi])];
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
    const text = readFileSync(target, 'utf8');
    if (text.split(before).length !== 2) throw new Error(`NSH ${version} source mismatch in ${file}`);
    writeFileSync(target, text.replace(before, () => after));
  }
  return checkout;
}
