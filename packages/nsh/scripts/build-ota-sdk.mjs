import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nshVersion as version } from './nsh-toolchain.mjs';

const [platform, ...abis] = process.argv.slice(2);
if (!['ios', 'android'].includes(platform) || (platform === 'ios' && abis.length)) throw new Error('Usage: node build-ota-sdk.mjs ios|android [android ABI ...]');
const output = fileURLToPath(new URL('../.nsh/', import.meta.url));
const archiveHash = '2b9569b4771336c3cfefc8eb9c5b3ae8984c2e2ef0a10d26e8ef2efde8d2aca1';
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
        if (activity != activity(getContext()) || state == lifecycle) return;`, `    private java.util.function.BooleanSupplier hostPresentation;

    /** Keep the current JS operation while a system document picker covers this activity. UI thread. */
    public void setHostPresentation(java.util.function.BooleanSupplier presenting) {
        hostPresentation = presenting;
    }

    /** The view's activity reported \`state\` (\`lifecycle()\`'s values). */
    private void activityState(Activity activity, int state) {
        if (activity != activity(getContext()) || state == lifecycle) return;
        if (state != 0 && hostPresentation != null && hostPresentation.getAsBoolean()) return;`);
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
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/ScrollBox.java', `        void start(int pos, int velocity, int max, int over, boolean bounces) {
            bounded = bounces;
            shift = 0;
            last = 0;
            if (bounded) {
                curve.fling(pos, 0, velocity, 0, 0, Math.max(0, max), 0, 0, over, 0);
            } else {
                // Keep the release curve but consume deltas against the live view.
                // A layout or anchor adjustment must not restart the curve.
                curve.fling(0, 0, velocity, 0, Integer.MIN_VALUE, Integer.MAX_VALUE, 0, 0, 0, 0);
            }
        }`, `        void start(int pos, int velocity, int max, int over, boolean bounces) {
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
  // Adapt detent bottom-sheet body bottom padding once settled (zero relayout during drag/spring,
  // zero wrapper for non-detent sheets), eliminating the empty bottom band at the 98% detent while
  // keeping the last item reachable above the visible edge or lifted footer at the 72% detent.
  edit('crates/nsh-base/src/sheet.rs', `                .child(when(move || props.grabber.get(), move || detents.grabber()))
                .child(props.children)
                .child(when(`, `                .child(when(move || props.grabber.get(), move || detents.grabber()));
            panel = if footer_stop.is_some() {
                panel.child(
                    view()
                        .flex_1()
                        .min_h(Points::ZERO)
                        .style_with(move |s| {
                            let pad = detents.settled_bottom_inset();
                            if pad > Points::ZERO { s.pb(pad) } else { s }
                        })
                        .child(props.children),
                )
            } else {
                panel.child(props.children)
            };
            panel = panel.child(when(`);
  edit('crates/nsh-base/src/sheet.rs', `    /// A finger moves it.
    dragging: Stored<bool>,
    owner: Owner,`, `    /// A finger moves it.
    dragging: Stored<bool>,
    /// Bottom inset applied once settled at a smaller detent (0 while dragging or at the largest detent).
    settled_inset: Signal<Points>,
    /// Cancels a pending settled-inset commit if another drag or detent move starts.
    inset_generation: Stored<u64>,
    owner: Owner,`);
  edit('crates/nsh-base/src/sheet.rs', `            aimed: stored(None),
            dragging: stored(false),
            owner: Owner::current(),`, `            aimed: stored(None),
            dragging: stored(false),
            settled_inset: signal(Points::ZERO),
            inset_generation: stored(0),
            owner: Owner::current(),`);
  edit('crates/nsh-base/src/sheet.rs', `    /// The panel's height: its largest detent's (tracked).
    fn largest(self) -> Option<Points> {
        self.heights
            .with(|h| h.iter().copied().max_by(|a, b| a.0.total_cmp(&b.0)))
    }`, `    /// The panel's height: its largest detent's (tracked).
    fn largest(self) -> Option<Points> {
        self.heights
            .with(|h| h.iter().copied().max_by(|a, b| a.0.total_cmp(&b.0)))
    }

    /// Bottom inset of the visible viewport when settled at a smaller detent.
    fn settled_bottom_inset(self) -> Points {
        if keyboard_lift() > Points::ZERO {
            return Points::ZERO;
        }
        self.settled_inset.get()
    }

    fn commit_settled_inset(self, target: f32, end: Option<nsh_core::element::AnimationEnd>) {
        let next = Points(target.max(0.0));
        let generation = self.inset_generation.get().wrapping_add(1);
        self.inset_generation.replace(generation);
        if end.is_none() || (self.settled_inset.get_untracked().0 - next.0).abs() < 0.5 {
            if self.settled_inset.get_untracked() != next {
                self.settled_inset.set(next);
            }
            return;
        }
        let commit = move || {
            if self.inset_generation.get() == generation
                && !self.dragging.get()
                && self.settled_inset.get_untracked() != next
            {
                self.settled_inset.set(next);
            }
        };
        let Some(end) = end else { return };
        // Wait for the spring to finish (with a cap for platforms that do not report completion)
        // so zero relayout happens during the 60/90Hz transition.
        self.owner.run(|| {
            spawn(async move {
                if end.await {
                    commit();
                }
            });
            set_timeout(std::time::Duration::from_millis(650), commit);
        });
    }`);
  edit('crates/nsh-base/src/sheet.rs', `                } else if self.aimed.replace(None).is_some_and(|y| y != 0.0) {
                    // The detents went while it rested lower: back to
                    // where a sheet without them rests.
                    self.motion.come_in();
                }`, `                } else if self.aimed.replace(None).is_some_and(|y| y != 0.0) {
                    // The detents went while it rested lower: back to
                    // where a sheet without them rests.
                    self.commit_settled_inset(0.0, None);
                    self.motion.come_in();
                }`);
  edit('crates/nsh-base/src/sheet.rs', `    fn laid_out(self, height: Points) {
        if self.laid.get_untracked() != height {
            self.laid.set(height);
        }
        let target = self.target_untracked();
        self.motion.rest_at(target.unwrap_or(0.0));
    }`, `    fn laid_out(self, height: Points) {
        if self.laid.get_untracked() != height {
            self.laid.set(height);
        }
        let target = self.target_untracked();
        self.motion.rest_at(target.unwrap_or(0.0));
        if !self.dragging.get() && !self.motion.settled.get_untracked() {
            self.commit_settled_inset(target.unwrap_or(0.0), None);
        }
    }`);
  edit('crates/nsh-base/src/sheet.rs', `    fn go_to(self, y: f32, velocity: Option<f32>) {
        self.aimed.replace(Some(y));
        if reduce_motion() {
            self.motion.drag_y.set(y);
            return;
        }
        let mut spring = Spring::new(DETENT_SPRING_MS).damping_ratio(DETENT_DAMPING);
        spring.velocity = velocity;
        self.motion.drag_y.spring(y, spring);
    }`, `    fn go_to(self, y: f32, velocity: Option<f32>) {
        self.aimed.replace(Some(y));
        if reduce_motion() {
            self.motion.drag_y.set(y);
            self.commit_settled_inset(y, None);
            return;
        }
        let mut spring = Spring::new(DETENT_SPRING_MS).damping_ratio(DETENT_DAMPING);
        spring.velocity = velocity;
        let end = self.motion.drag_y.spring(y, spring);
        self.commit_settled_inset(y, Some(end));
    }`);
  edit('crates/nsh-base/src/sheet.rs', `    /// A finger took the panel.
    fn grab(self) {
        self.dragging.replace(true);
        self.aimed.replace(None);
    }`, `    /// A finger took the panel.
    fn grab(self) {
        self.dragging.replace(true);
        self.aimed.replace(None);
        let generation = self.inset_generation.get().wrapping_add(1);
        self.inset_generation.replace(generation);
    }`);
}

// xtask embeds its checkout path and reads build products directly from it.
const cache = path.join(output, 'ota-sdk-cache', platform);
const source = path.join(cache, 'source');
const target = path.join(source, 'target');
const dist = path.join(source, 'dist/nsh');
const staging = path.join(target, platform === 'ios' ? 'ios-embed' : 'android');
const marker = '.yuri-ota-sdk-source';
const sourceHash = createHash('sha256').update(JSON.stringify([version, archiveHash, patches])).digest('hex');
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
  writeFileSync(path.join(dist, `yuri-ota-sdk-${platform}`), `${version}\n`);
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

  const archive = path.join(work, 'source.tar.gz');
  const checkout = path.join(work, `nsh-${version}`);
  const options = { cwd: work, stdio: 'inherit' };
  execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', `https://codeload.github.com/longbridge/nsh/tar.gz/refs/tags/v${version}`, '--output', archive], options);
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
  writeFileSync(path.join(checkout, marker), sourceHash);
  rmSync(source, { recursive: true, force: true });
  renameSync(checkout, source);
}
