package com.longbridge.nsh;

import android.os.Build;
import android.view.View;
import android.view.ViewGroup;
import android.view.MotionEvent;
import android.view.Choreographer;

final class Box extends ViewGroup {
    GlassMotion glassMotion;
    int pointerEvents;
    Box first, last;
    View anchorView;
    float anchorX, anchorY, anchorW, anchorH;
    boolean hasAnchor;
    void setAnchor(View view, float x, float y, float w, float h) {
        anchorView = view; anchorX = x; anchorY = y; anchorW = w; anchorH = h;
        hasAnchor = w > 0 && h > 0;
    }
    static void placeChild(View child, int l, int t, int r, int b) { child.layout(l, t, r, b); }
    @Override public int getChildCount() { return last != null ? 6 : !children.isEmpty() ? children.size() : 1; }
    @Override public View getChildAt(int index) {
        if (!children.isEmpty()) return children.get(index);
        return index == 0 ? first : index == 5 ? last : null;
    }
}

final class Decor {
    AndroidGlass androidGlass;
    float[] radii = { 24, 24, 24, 24 };
}

/** Plain JVM checks for VivoMaterial and its binding against android.* test doubles. */
public final class VivoMaterialTest {
    private static int checks;

    private static void check(boolean condition, String label) {
        checks++;
        if (!condition) throw new AssertionError(label);
    }

    private static void reset() {
        Build.BRAND = "vivo";
        Build.MANUFACTURER = "vivo";
        Build.MODEL = "V2500";
        Build.VERSION.SDK_INT = 36;
        VivoMaterial.resetForTesting();
    }

    private static View view(int w, int h) {
        View v = new View();
        v.width = w;
        v.height = h;
        return v;
    }

    public static void main(String[] args) {
        reset();
        check(VivoMaterial.supported(), "vivo phone on Android 16 supported");

        View light = view(200, 100);
        check(VivoMaterial.apply(light, false, 20f), "light apply succeeds");
        check(light.calls.equals(java.util.List.of("material:409,1", "region:200.0x100.0,r=20.0",
                "blur:0.024", "glass:120.0,32.0", "iteration:3", "g2:true", "fps:60,true", "forceBg:false")),
                "apply OriginOS fast-path G2/60fps/iter3 glass: " + light.calls);

        View dark = view(200, 100);
        check(VivoMaterial.apply(dark, true, 20f), "dark apply succeeds");
        check(dark.calls.get(0).equals("material:411,1"), "dark style 411");
        check(light.alpha == 1 && light.edge == 1 && light.highlight == 1, "light preset unchanged");
        check(dark.alpha == 1 && dark.edge == .14f && dark.highlight == 0 && dark.rimWidth == 2, "dim edges without blending unfiltered content back into dark glass");
        View partial = view(200, 100);
        partial.alphaThrows = true;
        check(VivoMaterial.apply(partial, true, 20f) && partial.edge == .14f && !partial.calls.contains("clear"), "optional alpha failure preserves glass and edge control");

        View big = view(200, 100);
        VivoMaterial.apply(big, false, 9999f);
        check(big.calls.get(1).endsWith("r=50.0"), "radius clamped to half of smaller side");
        View neg = view(200, 100);
        VivoMaterial.apply(neg, false, -5f);
        check(neg.calls.get(1).endsWith("r=0.0"), "negative radius clamped to 0");
        View nan = view(200, 100);
        VivoMaterial.apply(nan, false, Float.NaN);
        check(nan.calls.get(1).endsWith("r=0.0"), "NaN radius clamped to 0");
        View inf = view(200, 100);
        VivoMaterial.apply(inf, false, Float.POSITIVE_INFINITY);
        check(inf.calls.get(1).endsWith("r=50.0"), "infinite radius clamped");

        View zero = view(0, 100);
        check(!VivoMaterial.apply(zero, false, 10f), "zero width rejected");
        check(zero.calls.isEmpty(), "zero width makes no calls");
        View noHeight = view(100, 0);
        check(!VivoMaterial.apply(noHeight, false, 10f) && noHeight.calls.isEmpty(), "zero height rejected");
        check(!VivoMaterial.apply(null, false, 10f), "null view rejected");

        View rejected = view(200, 100);
        rejected.materialResult = false;
        check(!VivoMaterial.apply(rejected, false, 10f), "setMaterial false fails");
        check(rejected.calls.get(rejected.calls.size() - 1).equals("clear"), "setMaterial failure rolls back");
        check(rejected.calls.stream().noneMatch(c -> c.startsWith("region:")), "no region after rejected material");

        View throwing = view(200, 100);
        throwing.regionThrows = true;
        check(!VivoMaterial.apply(throwing, true, 10f), "region exception fails");
        check(throwing.calls.get(throwing.calls.size() - 1).equals("clear"), "region failure rolls back");

        View cleared = view(200, 100);
        VivoMaterial.clear(cleared);
        check(cleared.calls.equals(java.util.List.of("clear")), "clear does not install a new preset");
        VivoMaterial.clear(null);

        View tablet = view(200, 100);
        tablet.resources.configuration.smallestScreenWidthDp = 600;
        check(AndroidGlass.provider(tablet) == AndroidGlass.Provider.ORIGIN_OS, "600dp foldable/tablet selects OriginOS provider");
        check(VivoMaterial.apply(tablet, false, 10f), "600dp foldable/tablet apply succeeds");
        check(VivoMaterial.applyMenu(tablet, true, 24f), "600dp foldable/tablet menu apply succeeds");
        View largePad = view(1200, 288);
        largePad.resources.configuration.smallestScreenWidthDp = 840;
        check(VivoMaterial.applyHeader(largePad), "840dp tablet header apply succeeds");
        check(AndroidGlass.provider(null) == null && !VivoMaterial.applyHeader(null), "null view safely rejected");

        // Unfolding and folding mid-session preserves active OriginOS glass without dropping the material.
        View foldable = view(320, 48);
        foldable.attached = true;
        foldable.resources.configuration.smallestScreenWidthDp = 360;
        Decor foldDecor = new Decor();
        AndroidGlass.update(foldable, foldDecor, true, -1, 0);
        check(foldDecor.androidGlass != null && foldDecor.androidGlass.active, "folded state activates OriginOS glass");
        foldable.resources.configuration.smallestScreenWidthDp = 720;
        foldable.width = 640;
        foldable.layout.onLayoutChange(foldable, 0, 0, 640, 48, 0, 0, 320, 48);
        check(foldDecor.androidGlass.active, "unfolding to wide mode preserves OriginOS glass");
        foldable.resources.configuration.smallestScreenWidthDp = 360;
        foldable.width = 320;
        foldable.layout.onLayoutChange(foldable, 0, 0, 320, 48, 0, 0, 640, 48);
        check(foldDecor.androidGlass.active, "refolding keeps OriginOS glass active");

        reset();
        Build.BRAND = "iQOO";
        VivoMaterial.resetForTesting();
        check(!VivoMaterial.supported(), "iQOO brand excluded");
        View iqoo = view(200, 100);
        check(!VivoMaterial.apply(iqoo, false, 10f) && iqoo.calls.isEmpty(), "iQOO apply is a no-op");
        VivoMaterial.clear(iqoo);
        check(iqoo.calls.isEmpty(), "unsupported clear is a no-op");

        reset();
        Build.MODEL = "iQOO 15";
        VivoMaterial.resetForTesting();
        check(!VivoMaterial.supported(), "iQOO model under vivo brand excluded");

        reset();
        Build.BRAND = "xiaomi";
        VivoMaterial.resetForTesting();
        check(!VivoMaterial.supported(), "other brand excluded");

        reset();
        Build.VERSION.SDK_INT = 35;
        VivoMaterial.resetForTesting();
        check(!VivoMaterial.supported(), "Android 15 excluded");

        reset();
        check(VivoMaterial.supported(), "capability cached positive");
        Build.BRAND = "xiaomi";
        check(VivoMaterial.supported(), "result cached, not re-evaluated per call");

        reset();
        View bar = view(320, 48);
        Decor decor = new Decor();
        AndroidGlass.update(bar, decor, true, -1, 0);
        check(!decor.androidGlass.active && bar.calls.isEmpty(), "wait for attachment");
        bar.attached = true;
        bar.attach.onViewAttachedToWindow(bar);
        int bindCalls = bar.calls.size();
        check(decor.androidGlass.active && bindCalls == 8, "activate on attach: " + bar.calls);
        for (int i = 0; i < 500; i++) {
            AndroidGlass.update(bar, decor, true, -1, 0);
            bar.layout.onLayoutChange(bar, 0, i, 320, i + 48, 0, i - 1, 320, i + 47);
        }
        check(bar.calls.size() == bindCalls, "scrolling and unchanged styles do not reapply");
        decor.androidGlass.onVisibility(bar, false);
        check(bar.materialSuppressed, "covered/hidden glass suppresses blur updates");
        decor.androidGlass.onVisibility(bar, true);
        check(!bar.materialSuppressed, "visible glass resumes blur updates immediately");
        AndroidGlass.update(bar, decor, true, 0xff000000, 0);
        check(bar.calls.contains("material:411,1"), "dark app theme");
        int beforeResize = bar.calls.size();
        bar.height = 36;
        bar.layout.onLayoutChange(bar, 0, 0, 320, 36, 0, 0, 320, 48);
        check(bar.calls.subList(beforeResize, bar.calls.size()).stream().anyMatch(c -> c.endsWith("36.0,r=18.0")), "resize refreshes bounds");
        bar.regionThrows = true;
        decor.radii[0] = 12;
        AndroidGlass.update(bar, decor, true, 0xff000000, 0);
        check(!decor.androidGlass.active, "failed geometry restores fallback");
        bar.regionThrows = false;
        bar.iterationThrows = true;
        AndroidGlass.update(bar, decor, true, 0xff000000, 0);
        check(!decor.androidGlass.active && bar.calls.get(bar.calls.size()-1).equals("clear"), "iteration failure rolls back");
        bar.iterationThrows = false;
        AndroidGlass.update(bar, decor, true, 0xff000000, 0);
        check(decor.androidGlass.active, "same-size recovery after a failed preset");
        bar.attach.onViewDetachedFromWindow(bar);
        bar.attach.onViewAttachedToWindow(bar);
        check(decor.androidGlass.active, "reattach retries");
        AndroidGlass.update(bar, decor, false, -1, 0);
        check(bar.layout == null && bar.attach == null && decor.androidGlass == null
                && bar.calls.get(bar.calls.size() - 1).equals("clear"), "recycling drops material and observers");
        View header = view(1080, 288);
        header.attached = true;
        Decor toolbar = new Decor();
        AndroidGlass.update(header, toolbar, true, 0, 10);
        for (int i = 0; i < 500; i++) AndroidGlass.update(header, toolbar, true, 0, 10);
        check(toolbar.androidGlass.hasHeaderBlur() && header.calls.equals(java.util.List.of("material:0,1",
                "region:1080.0x288.0,r=0.0", "toolbar:0.05,0.4", "gradient:1.0,0.0",
                "iteration:3", "fps:60,true", "suppressed:false")), "toolbar is content-only, untinted, 60fps/iter3 and bound once: " + header.calls);
        toolbar.androidGlass.onAlpha(header, 0f);
        check(header.alpha == 0f && header.materialSuppressed, "header at scrollY=0 zeros material alpha and suppresses blur");
        toolbar.androidGlass.onAlpha(header, 0.6f);
        check(header.alpha == 0.6f && !header.materialSuppressed, "scrolling header fades material alpha and resumes immediately");
        toolbar.androidGlass.onVisibility(header, false);
        check(header.materialSuppressed, "covered screen header suppresses blur");
        toolbar.androidGlass.onVisibility(header, true);
        check(header.alpha == 0.6f && !header.materialSuppressed, "uncovered screen header restores immediately");
        header.rejectGradient = true;
        header.width++;
        AndroidGlass.update(header, toolbar, true, 0, 10);
        check(!toolbar.androidGlass.hasHeaderBlur() && header.calls.get(header.calls.size() - 1).equals("clear"), "toolbar failure restores fallback");
        for (int interval : new int[]{8, 11, 16}) {
            checkMotion(interval);
            checkSlider(interval);
            checkTap(interval);
        }
        checkMenuGlassAndMorph();
        System.out.println("VivoMaterialTest passed (" + checks + " checks)");
    }

    private static void checkMenuGlassAndMorph() {
        OriginMenuMorph.resetForTesting();
        check(OriginMenuMorph.supported(), "OriginOS menu morph supported when material is supported");

        // Verified 409/411 menu glass with richer blur (0.06), deeper refraction (135/48), iter 3, and dark rim (0.28).
        View menuLight = view(360, 240);
        check(VivoMaterial.applyMenu(menuLight, false, 48f), "light menu apply succeeds");
        check(menuLight.calls.contains("material:409,1") && menuLight.calls.contains("blur:0.06")
                && menuLight.calls.contains("glass:135.0,48.0") && menuLight.calls.contains("fps:60,true"),
                "light menu uses 409 with deeper blur, refraction, and 60fps");
        check(menuLight.rimWrites == 0 && menuLight.alpha == 1f, "light menu keeps full alpha");

        View menuDark = view(360, 240);
        check(VivoMaterial.applyMenu(menuDark, true, 48f), "dark menu apply succeeds");
        check(menuDark.calls.contains("material:411,1") && menuDark.edge == 0.28f && menuDark.rimWidth == 2,
                "dark menu uses 411 with crisp 0.28 rim");

        View menuRejected = view(360, 240);
        menuRejected.materialResult = false;
        check(!VivoMaterial.applyMenu(menuRejected, true, 48f), "rejected menu returns false");
        check(menuRejected.calls.get(menuRejected.calls.size() - 1).equals("clear"), "rejected menu rolls back");

        // Regular L1 button does not suppress fill/border; OriginOS menu suppresses opaque fill and border.
        Box pill = new Box();
        pill.width = 88; pill.height = 88; pill.attached = true;
        Decor pillDecor = new Decor();
        AndroidGlass.update(pill, pillDecor, true, 0xff111111, 2);
        check(pillDecor.androidGlass.active && !pillDecor.androidGlass.suppressesFill() && !pillDecor.androidGlass.suppressesBorder(),
                "L1 button keeps theme tint and border");

        // In-place OriginOS menu spring expansion on the popup's own glass View (zero extra Views in root).
        Box root = new Box();
        root.width = 1080; root.height = 2400; root.attached = true;
        Box button = new Box();
        button.layout(952, 120, 1040, 208);
        button.windowX = 952; button.windowY = 120;
        root.addView(button, 0);

        Box popup = new Box();
        popup.layout(620, 120, 1040, 560);
        popup.setAnchor(button, 952, 120, 88, 88);
        root.addView(popup, 1);

        Decor menuDecor = new Decor();
        menuDecor.radii = new float[]{48, 48, 48, 48};
        Choreographer frames = Choreographer.getInstance();
        AndroidGlass.update(popup, menuDecor, true, 0xff111111, 18); // bit 1 (nativeGlass) + bit 4 (menu)
        check(menuDecor.androidGlass.active && menuDecor.androidGlass.suppressesFill() && menuDecor.androidGlass.suppressesBorder(),
                "OriginOS menu binds 411 immediately and suppresses opaque fill/border");
        check(root.children.size() == 2, "in-place morph adds no unmanaged View to root");
        check(popup.calls.contains("material:411,1") && popup.sx < 1f && popup.sy < 1f && frames.pending != null,
                "open spring starts scaled on popup itself");

        frames.step(100);
        frames.step(180);
        check(popup.opacity > 0f && button.opacity == 0f, "mid-open fades popup in and hides covered button");
        frames.step(400);
        check(popup.opacity == 1f && popup.sx == 1f && popup.sy == 1f && button.opacity == 0f && frames.pending == null,
                "settle restores popup scale/alpha, keeps covered button hidden, and sleeps");

        // Detaching popup restores covered trigger cleanly and sleeps.
        root.removeView(popup);
        popup.attach.onViewDetachedFromWindow(popup);
        check(button.opacity == 1f && root.children.size() == 1 && frames.pending == null,
                "dismiss restores covered trigger immediately with zero stale Views");

        // Non-covered text trigger keeps its own visibility throughout open & close.
        Box titleTrigger = new Box();
        titleTrigger.layout(32, 120, 260, 200);
        titleTrigger.windowX = 32; titleTrigger.windowY = 120;
        root.addView(titleTrigger, 1);
        Box dropdown = new Box();
        dropdown.layout(32, 212, 420, 440);
        dropdown.setAnchor(titleTrigger, 32, 120, 228, 80);
        root.addView(dropdown, 2);
        Decor dropDecor = new Decor();
        AndroidGlass.update(dropdown, dropDecor, true, 0xff111111, 18);
        frames.step(500);
        frames.step(600);
        check(titleTrigger.opacity == 1f && dropDecor.androidGlass.active, "non-covered title menu stays visible while morphing");
        GlassMenuMorph.abortActive();
        check(frames.pending == null && titleTrigger.opacity == 1f, "abort cleans up active morph cleanly");
    }

    private static void checkTap(int interval) {
        Box bar = new Box(), plate = bar.first = new Box(), lens = bar.last = new Box();
        bar.width = 480; bar.height = 96; bar.attached = true;
        for (Box child : new Box[]{plate, lens}) {
            child.parent = bar; child.pointerEvents = 1; child.attached = true;
            child.width = 116; child.height = 80; child.left = 8;
        }
        AndroidGlass.update(bar, new Decor(), true, -1, 6);
        GlassMotion motion = bar.glassMotion;
        Choreographer frames = Choreographer.getInstance();
        motion.touch(new MotionEvent(0, 414, 1, 100));
        frames.step(100 + interval);
        check(plate.tx > 0 && plate.tx < 60 && plate.tx == lens.tx, "tap starts moving both layers before navigation");
        motion.touch(new MotionEvent(1, 414, 1, 120));
        float before = plate.left + plate.tx;
        for (Box child : new Box[]{plate, lens}) {
            child.left = 356;
            child.layout.onLayoutChange(child, 356, 8, 472, 88, 8, 8, 124, 88);
            check(Math.abs(child.left + child.tx - before) < .01, "layout commit preserves screen position before draw");
        }
        for (int t = 121; t <= 220; t += interval) frames.step(t);
        float mid = plate.left + plate.tx;
        check(mid > 124 && mid < 356 && plate.tx == lens.tx && lens.lens > 0, "short tap travels through intermediate slots with refraction");
        motion.touch(new MotionEvent(0, 66, 1, 221));
        frames.step(222);
        check(Math.abs(plate.left + plate.tx - mid) < 32, "retarget in flight without snapping to previous destination");
        for (int t = 230; t < 410; t += interval) frames.step(t);
        check(plate.left + plate.tx < mid, "reverse from current position");
        motion.touch(new MotionEvent(3, 66, 1, 410));
        for (int t = 411; t < 1600; t += interval) frames.step(t);
        check(plate.tx == 0 && lens.tx == 0 && frames.pending == null && plate.layout == null && lens.layout == null, "cancel returns to committed slot and sleeps");
        motion.touch(new MotionEvent(0, 66, 1, 1700));
        motion.touch(new MotionEvent(1, 66, 1, 1701));
        for (int t = 1700 + interval; t <= 1830; t += interval) frames.step(t);
        check(plate.tx < -120 && plate.tx > -356 && lens.tx == plate.tx && lens.lens == 48, "tap shorter than a frame still travels with optics");
        for (int t = 1831; t < 3100; t += interval) frames.step(t);
        check(plate.tx == 0 && lens.tx == 0 && frames.pending == null, "uncommitted tap returns to selected tab");
        bar.attach.onViewDetachedFromWindow(bar);
    }

    private static void checkSlider(int interval) {
        Box bar = new Box(), plate = bar.first = new Box(), lens = bar.last = new Box();
        Box row = new Box();
        bar.parent = row;
        bar.width = 480; bar.height = 96; bar.attached = true;
        for (Box child : new Box[]{plate, lens}) {
            child.parent = bar; child.pointerEvents = 1; child.attached = true;
            child.width = 116; child.height = 80; child.left = 8;
        }
        Decor decor = new Decor();
        AndroidGlass.update(bar, decor, true, -1, 6);
        GlassMotion motion = bar.glassMotion;
        Choreographer frames = Choreographer.getInstance();
        check(!bar.clipChildren && !bar.clipToPadding && !row.clipChildren && !row.clipToPadding, "tab bar and parent row disable clipping for expanding lens");
        check(lens.calls.isEmpty(), "idle tabs allocate no active lens");
        motion.touch(new MotionEvent(0, 66, 1, 100));
        frames.step(130);
        check(lens.lens == 24 && plate.opacity == .5f && lens.sx > 1 && lens.sy > lens.sx, "independent lens enters above the fading block");
        for (int t = 130 + interval; t < 900; t += interval) frames.step(t);
        check(Math.abs(lens.sx - 1.32f) < .0001 && Math.abs(lens.sy - 1.35f) < .0001 && plate.opacity == 0 && bar.sx == 1f, "OriginOS lens scales independently while outer dock stays steady");
        check(lens.lens == 48 && lens.dispersion == 1 && lens.calls.contains("glass:32.0,38.0") && frames.pending == null, "held optics settle and sleep");
        check(lens.edge == .79f && lens.rimWidth == 4 && lens.highlightWidth == 0, "light lens keeps the OriginUI rim after refraction changes");
        int writes = lens.rimWrites;
        int calls = lens.calls.size();
        for (int t = 901; t <= 1400; t++) {
            motion.touch(new MotionEvent(2, 66 + (t - 900) % 300, 1, t));
            if (t % interval == 0) frames.step(t);
        }
        frames.step(1401);
        check(lens.calls.size() == calls && lens.tx == 200 && plate.tx == lens.tx, "500 moves translate both layers without rebinding or recomputing optics");
        check(lens.rimWrites == writes, "steady drag does not reset edge lighting");
        check(lens.sx > 1.32f && lens.sy < 1.35f, "horizontal speed stretches and compresses the lens");
        motion.touch(new MotionEvent(1, 266, 1, 1410));
        check(android.view.VelocityTracker.active == 0, "release recycles the velocity tracker immediately");
        plate.left = lens.left = 240;
        frames.step(1430);
        check(lens.lens == 24 && lens.tx == plate.tx && lens.tx < 0, "halfway through refraction fade the slot update preserves position");
        frames.step(1450);
        check(lens.lens == 0 && plate.opacity == 0, "40 ms refraction ends before block returns");
        frames.step(1590);
        check(plate.opacity == .5f, "80 ms delay and 200 ms restoration");
        frames.step(1690);
        check(plate.opacity == 1 && lens.alpha == 0f && lens.materialSuppressed && lens.edge == 0f && lens.lens == 0f && lens.dispersion == 0f,
                "retire optics by zeroing lighting/refraction and suppressing pre-bound lens as soon as block is opaque");
        for (int t = 1690 + interval; t < 2600; t += interval) frames.step(t);
        check(plate.sx == 1 && plate.sy == 1 && lens.tx == 0 && frames.pending == null, "release clamps and sleeps");
        long materialBinds = lens.calls.stream().filter(c -> c.equals("material:0,1")).count();
        motion.touch(new MotionEvent(0, 298, 1, 2700));
        frames.step(2790);
        check(lens.calls.stream().filter(c -> c.equals("material:0,1")).count() == materialBinds && !lens.materialSuppressed && lens.alpha == 1f,
                "subsequent press reuses pre-bound slider material without rebinding");
        motion.reset();
        check(plate.opacity == 1 && lens.sx == 1 && lens.materialSuppressed && frames.pending == null, "focus loss restores both layers and suppresses lens");
        AndroidGlass.update(bar, decor, true, 0xff000000, 6);
        motion = bar.glassMotion;
        motion.touch(new MotionEvent(0, 298, 1, 2800));
        frames.step(2890);
        check(lens.edge == .79f && lens.highlight > 0 && lens.highlightWidth < lens.rimWidth && bar.edge == .14f, "narrow dark highlight only on the lens");
        motion.reset();
        lens.rejectRim = true;
        motion.touch(new MotionEvent(0, 298, 1, 2900));
        frames.step(2980);
        check(plate.opacity > 0 && lens.lens == 48, "unavailable rim retains visible selection and lens");
        motion.reset();
        lens.rejectRim = false;
        lens.rejectLens = true;
        motion.touch(new MotionEvent(0, 298, 1, 3000));
        motion.touch(new MotionEvent(2, 66, 1, 3100));
        frames.step(3110);
        check(plate.opacity == 1 && plate.tx == -232 && decor.androidGlass.active && lens.calls.get(lens.calls.size()-1).equals("clear"), "partial lens failure preserves shell and drag");
        check(android.view.VelocityTracker.active == 0, "failure and focus loss recycle trackers");
        bar.attach.onViewDetachedFromWindow(bar);
        check(bar.clipChildren && bar.clipToPadding && row.clipChildren && row.clipToPadding, "detach restores clip settings");
    }

    private static void checkMotion(int interval) {
        Box bar = new Box();
        bar.width = 480; bar.height = 96; bar.attached = true;
        Box plate = bar.first = new Box();
        plate.pointerEvents = 1; plate.width = 116; plate.height = 80; plate.left = 8; plate.parent = bar;
        Decor decor = new Decor();
        Choreographer frames = Choreographer.getInstance();
        AndroidGlass.update(bar, decor, true, -1, 2);
        check(bar.glassMotion == null, "resting material needs no gesture owner");
        AndroidGlass.update(bar, decor, true, -1, 6);
        GlassMotion motion = bar.glassMotion;
        int binds = bar.calls.size();
        motion.touch(new MotionEvent(0, 12, 1, 100));
        for (int i = 0; i < 500; i++) motion.touch(new MotionEvent(2, 12 + i, 1, 101));
        check(bar.sx == 1 && bar.tx == 0, "input updates targets without rendering");
        for (int t = 100 + interval; t < 1000; t += interval) frames.step(t);
        check(bar.sx == 1f && bar.sy == 1f && bar.tx == 0, "OriginOS tab dock stays steady without outer wobble");
        check(plate.tx == 348, "selection follows drag to last slot before release");
        check(frames.pending == null && bar.calls.size() == binds, "held state sleeps without reapplying glass");
        motion.touch(new MotionEvent(2, -300, 1, 1000));
        frames.step(1020);
        check(plate.tx == 0, "drag back to first slot follows finger");
        motion.touch(new MotionEvent(1, 0, 1, 1021));
        for (int t = 1021 + interval; t < 1900; t += interval) frames.step(t);
        check(frames.pending == null && bar.tx == 0 && bar.sx == 1 && bar.calls.size() == binds, "release settles without material work");
        check(plate.tx == 0, "reversed drag restores original selection");
        motion.touch(new MotionEvent(0, 66, 1, 1900));
        motion.touch(new MotionEvent(2, 298, 1, 1910));
        frames.step(1920);
        check(plate.tx == 232, "plate follows pointer without spring lag");
        motion.touch(new MotionEvent(3, 298, 1, 1921));
        for (int t = 1921 + interval; t < 2900; t += interval) frames.step(t);
        check(plate.tx == 0 && frames.pending == null, "cancel returns plate and sleeps");
        motion.touch(new MotionEvent(0, 66, 1, 3000));
        motion.touch(new MotionEvent(2, 310, 1, 3010));
        frames.step(3020);
        motion.touch(new MotionEvent(1, 310, 1, 3021));
        plate.left = 240;
        frames.step(3021 + interval);
        check(plate.tx > 0 && plate.tx <= 12, "release uses the new slot without adding the drag twice");
        for (int t = 3021 + interval * 2; t < 4000; t += interval) frames.step(t);
        check(plate.tx == 0 && frames.pending == null, "new selection settles at layout position");
        // Off-center grab starts smoothly without jumping, and delayed layout commit after drag release never pulls backward.
        plate.left = 8;
        motion.touch(new MotionEvent(0, 100, 1, 4100));
        motion.touch(new MotionEvent(2, 118, 1, 4110));
        frames.step(4120);
        check(Math.abs(plate.tx - 18f) < .01f, "off-center grab tracks finger delta without teleporting");
        motion.touch(new MotionEvent(2, 260, 1, 4130));
        frames.step(4140);
        motion.touch(new MotionEvent(1, 260, 1, 4150));
        // Frame before JS commits layout: selection must glide forward toward slot 2 (240), not yank back to slot 0 (8).
        float atRelease = plate.left + plate.tx;
        frames.step(4150 + interval);
        float beforeCommit = plate.left + plate.tx;
        check(beforeCommit >= atRelease && beforeCommit <= 240.5f, "drag release glides forward before async layout commit");
        plate.left = 240;
        plate.layout.onLayoutChange(plate, 240, 8, 356, 88, 8, 8, 124, 88);
        check(Math.abs(plate.left + plate.tx - beforeCommit) < .01f, "async drag layout commit preserves screen position");
        for (int t = 4150 + interval * 2; t < 5000; t += interval) frames.step(t);
        check(plate.tx == 0 && plate.layout == null && frames.pending == null, "delayed drag commit settles cleanly and detaches listener");
        motion.touch(new MotionEvent(0, 298, 1, 5100));
        motion.touch(new MotionEvent(2, 66, 1, 5110));
        frames.step(5120);
        check(plate.tx == -232, "drag back to first slot");
        motion.reset();
        check(plate.tx == 0 && frames.pending == null, "focus loss clears displacement");
        android.animation.ValueAnimator.enabled = false;
        motion.touch(new MotionEvent(0, 0, 1, 2000));
        check(frames.pending == null, "system animation switch respected");
        android.animation.ValueAnimator.enabled = true;
        Box editor = new Box();
        bar.parent = editor;
        AndroidGlass.update(bar, decor, true, -1, 14);
        check(bar.glassMotion == null && editor.glassMotion != null, "editor owns touches on independent plate");
        editor.glassMotion.touch(new MotionEvent(0, 0, 1, 2100));
        frames.step(2150);
        check(bar.sx > 1 && editor.sx == 1 && editor.tx == 0, "only plate scales");
        bar.attach.onViewDetachedFromWindow(bar);
        check(frames.pending == null && editor.glassMotion == null && bar.sx == 1, "detach clears motion");
    }
}
