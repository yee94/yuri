package com.longbridge.nsh;

import android.os.Build;
import android.view.Choreographer;
import android.view.MotionEvent;
import android.view.View;
import java.util.List;

public final class XiaomiMaterialTest {
    private static int checks;
    private static final List<String> CLEAR = List.of("type:0", "blur:0,0", "enhance:0,12288", "btype:0", "blend:clear",
            "radius:0", "view:0", "background:0", "window:false");

    private static void check(boolean ok, String label) {
        checks++;
        if (!ok) throw new AssertionError(label);
    }

    private static boolean near(float a, float b) { return Math.abs(a - b) < 1e-3f; }

    private static void checkLightGlass(View view) {
        float[] p = view.optics;
        check(p[4] == 0f && p[6] == 0f && p[7] == 0f,
                "light glass must not dim the background: curve=" + p[4] + ", brightness=" + p[6] + ", darker=" + p[7]);
    }

    private static boolean endsWith(List<String> calls, List<String> tail) {
        return calls.size() >= tail.size() && calls.subList(calls.size() - tail.size(), calls.size()).equals(tail);
    }

    private static boolean noVivo(List<String> calls) {
        return calls.stream().noneMatch(c -> c.startsWith("material:") || c.startsWith("region:")
                || c.startsWith("glass:") || c.startsWith("toolbar:") || c.startsWith("gradient:") || c.equals("clear"));
    }

    private static long count(List<String> calls, String prefix) {
        return calls.stream().filter(c -> c.startsWith(prefix)).count();
    }

    private static View view(int w, int h) {
        View v = new View();
        v.width = w;
        v.height = h;
        v.attached = true;
        return v;
    }

    private static void system(String blur, Integer enable, Integer style, String bionic) {
        XiaomiMaterial.setSystemStateForTesting(blur, enable, style, bionic);
    }

    public static void main(String[] args) {
        Build.BRAND = args[0];
        XiaomiMaterial.resetForTesting();
        check(!AndroidGlass.supportsSlider(AndroidGlass.Provider.ORIGIN_OS), "OriginOS lens is isolated");
        if (args.length > 1) {
            isolation();
            System.out.println(Build.BRAND + " isolation passed");
            return;
        }
        system(null, null, null, null);
        check(XiaomiMaterial.hasBlurApi() && XiaomiMaterial.hasGlassApi() && XiaomiMaterial.supportsGlass(null), "layered API resolved");
        bionics();
        classic();
        disabled();
        header();
        for (int interval : new int[] { 8, 11, 16 }) slider(interval);
        sliderClassic();
        menuMorph();
        System.out.println(Build.BRAND + " material checks passed (" + checks + " checks)");
    }

    private static void menuMorph() {
        system(null, null, null, null);
        GlassMenuMorph.resetForTesting();
        Box root = new Box();
        root.width = 1080; root.height = 2400; root.attached = true;
        check(AndroidGlass.supportsMenuMorph(AndroidGlass.Provider.HYPER_OS, root), "HyperOS supports native menu morph");
        check(!AndroidGlass.supportsMenuMorph(AndroidGlass.Provider.ORIGIN_OS, root), "OriginOS menu morph stays isolated on Xiaomi");

        // Static Bionics menu glass uses richer blur (20/48 dp -> 40/96 px at density 2) and never passes window blur.
        View staticMenu = view(360, 240);
        check(XiaomiMaterial.applyMenu(staticMenu, true, 48f), "HyperOS Bionics applyMenu succeeds");
        check(staticMenu.calls.contains("blur:40,96") && staticMenu.calls.contains("size:360.0,240.0")
                && !staticMenu.calls.contains("window:true") && noVivo(staticMenu.calls),
                "HyperOS menu uses richer blur and stays isolated: " + staticMenu.calls);
        check(XiaomiMaterial.applyMenu(staticMenu, false, 48f), "switch menu to light glass");
        checkLightGlass(staticMenu);
        check(XiaomiMaterial.updateMenuMorph(staticMenu, true, false, 360, 240, 48f, new float[42], 1f), "light menu morph");
        checkLightGlass(staticMenu);

        // In-place HyperOS Bionics spring expansion directly on popup View with live 42-slot optical pulse.
        Box button = new Box();
        button.layout(952, 120, 1040, 208);
        button.windowX = 952; button.windowY = 120;
        root.addView(button, 0);

        Box popup = new Box();
        popup.layout(620, 120, 1040, 560);
        popup.setAnchor(button, 952, 120, 88, 88);
        root.addView(popup, 1);

        Decor menuDecor = new Decor();
        menuDecor.radii = new float[] { 48, 48, 48, 48 };
        Choreographer frames = Choreographer.getInstance();
        AndroidGlass.update(popup, menuDecor, true, 0xff161616, 18); // bit 1 + bit 4 (menu)
        check(menuDecor.androidGlass.active && menuDecor.androidGlass.provider.fillDivisor == 4
                        && !menuDecor.androidGlass.suppressesFill() && !menuDecor.androidGlass.suppressesBorder(),
                "HyperOS menu binds Bionics immediately and keeps a light theme tint");
        check(root.children.size() == 2 && popup.calls.contains("blur:40,96") && noVivo(popup.calls),
                "in-place HyperOS morph adds no unmanaged View to root");
        check(popup.sx < 1f && popup.sy < 1f && frames.pending != null, "open spring starts scaled on popup itself");

        frames.step(100);
        frames.step(200);
        check(popup.glassWrites >= 2 && popup.optics[32] > 3.2f && popup.opacity > 0f && button.opacity == 0f,
                "mid-open pulses Bionics refraction, reveals popup, and hides covered button");
        frames.step(400);
        check(popup.opacity == 1f && popup.sx == 1f && popup.sy == 1f && near(popup.optics[32], 3.2f)
                && button.opacity == 0f && frames.pending == null,
                "settle restores resting Bionics refraction, keeps covered button hidden, and sleeps");

        // Detaching popup restores covered trigger immediately and clears material.
        root.removeView(popup);
        popup.attach.onViewDetachedFromWindow(popup);
        check(button.opacity == 1f && root.children.size() == 1 && endsWith(popup.calls, CLEAR) && frames.pending == null,
                "dismiss restores covered trigger and clears HyperOS material with zero stale Views");

        // Classic blur HyperOS (material_style == 0) expands in-place with zero setMiGlass calls.
        system(null, null, 0, null);
        Box classicPopup = new Box();
        classicPopup.layout(620, 120, 1040, 480);
        classicPopup.setAnchor(button, 952, 120, 88, 88);
        root.addView(classicPopup, 1);
        Decor classicDecor = new Decor();
        classicDecor.radii = new float[] { 48, 48, 48, 48 };
        AndroidGlass.update(classicPopup, classicDecor, true, 0xff161616, 18);
        check(classicDecor.androidGlass.active && classicPopup.glassWrites == 0 && classicPopup.calls.contains("radius:72"),
                "classic mode binds stronger Gaussian blur without setMiGlass");
        frames.step(2000);
        frames.step(2140);
        check(classicPopup.glassWrites == 0 && classicPopup.sx > 0.42f, "classic frames expand smoothly without calling setMiGlass");
        GlassMenuMorph.abortActive();
        check(button.opacity == 1f && root.children.size() == 2 && frames.pending == null, "abort restores trigger and sleeps");
        root.removeView(classicPopup);
        system(null, null, null, null);
    }

    private static void isolation() {
        View v = view(200, 40);
        Decor d = new Decor();
        AndroidGlass.update(v, d, true, -1, 2);
        check(!XiaomiMaterial.supported(v) && d.androidGlass == null && v.calls.isEmpty()
                && v.attach == null && v.layout == null, "unsupported device must not bind or invoke OEM methods");
        View header = view(1080, 288);
        Decor toolbar = new Decor();
        toolbar.radii[0] = 0;
        AndroidGlass.update(header, toolbar, true, 0, 10);
        check(toolbar.androidGlass == null && header.calls.isEmpty(), "header isolated");
        check(!XiaomiMaterial.applyHeader(header) && !XiaomiMaterial.beginSlider(header)
                && !XiaomiMaterial.updateSlider(header, new float[42]) && header.calls.isEmpty(), "direct vendor entry points are no-ops");
        check(!HyperHeader.supported() && !HyperSlider.supported(v) && !HyperSlider.supported(null)
                && !XiaomiMaterial.hasBlurApi() && !XiaomiMaterial.hasGlassApi(), "no vendor API bound");
        check(!AndroidGlass.supportsHeaderBlur(AndroidGlass.Provider.HYPER_OS) && !AndroidGlass.supportsSlider(AndroidGlass.Provider.HYPER_OS, v)
                && !AndroidGlass.supportsMenuMorph(AndroidGlass.Provider.HYPER_OS, v)
                && AndroidGlass.createSlider(AndroidGlass.Provider.HYPER_OS, v, false) == null, "provider flags are false");
        XiaomiMaterial.clear(v);
        check(v.calls.isEmpty(), "clear is a no-op");
    }

    private static void bionics() {
        system(null, null, null, null);
        View pre = new View();
        pre.width = 200; pre.height = 40;
        Decor pd = new Decor();
        AndroidGlass.update(pre, pd, true, -1, 2);
        check(pre.calls.isEmpty(), "no calls before attach");
        pre.attached = true;
        pre.rejectGlass = true;
        pre.attach.onViewAttachedToWindow(pre);
        check(!pd.androidGlass.active && endsWith(pre.calls, CLEAR), "rejected optics roll back to opaque paint");
        check(count(pre.calls, "glass42") == 1, "rejected optics attempted once");
        pre.rejectGlass = false;
        AndroidGlass.update(pre, pd, true, -1, 2);
        check(pd.androidGlass.active && pre.optics.length == 42 && pre.optics[19] <= 20, "same bounds retry with valid geometry");

        View o = view(200, 40);
        Decor od = new Decor();
        AndroidGlass.update(o, od, true, -1, 2);
        check(o.calls.equals(List.of("window:false", "background:1", "view:1", "blend:clear", "type:1", "size:200.0,40.0",
                "blur:32,80", "glass42", "enhance:8192,12288")), "bionics order and physical-pixel blur: " + o.calls);
        float edge = Math.min(52f, Math.min(20f, 40 * .45f)), thickness = Math.min(56f, Math.min(20f, 40 * .48f));
        check(near(o.optics[19], edge) && near(o.optics[21], thickness), "edge and thickness follow radius and bounds");
        check(o.optics[32] >= 3f && near(o.optics[32], 3.2f) && o.optics[18] == 1f, "visible refraction, full alpha");
        check(near(o.optics[5], 1.35f) && near(o.optics[28], 1.15f) && near(o.optics[24], .85f)
                && near(o.optics[14], .06f) && near(o.optics[15], .08f) && near(o.optics[16], .12f) && o.optics[34] == 0f, "light optics");
        int count = o.calls.size();
        o.layout.onLayoutChange(o, 1, 1, 201, 41, 0, 0, 200, 40);
        check(count == o.calls.size(), "translation does not resubmit glass");
        float light = o.optics[28];
        AndroidGlass.update(o, od, true, 0xff101010, 2);
        check(o.optics[28] < light && near(o.optics[4], .24f) && near(o.optics[5], 1.25f) && near(o.optics[7], .15f) && near(o.optics[24], .55f)
                && o.optics[14] == 0 && o.optics[15] == 0 && o.optics[16] == 0 && near(o.optics[34], .08f) && o.optics[32] >= 3f,
                "dark theme: lower highlights, no fixed white layer, same refraction");
        o.width = 310;
        AndroidGlass.update(o, od, true, -1, 2);
        check(o.calls.contains("size:310.0,40.0") && o.optics[28] == light, "resize and return to light");
        check(!o.calls.contains("window:true") && noVivo(o.calls), "no window pass or vivo path");
        int writes = o.glassWrites;
        o.attach.onViewDetachedFromWindow(o);
        check(o.glassWrites == writes && endsWith(o.calls, CLEAR), "detach clears without an empty setMiGlass");

        // Round header action on a warm light surface, even with a dark system appearance.
        View action = view(84, 84);
        action.getResources().getConfiguration().uiMode = android.content.res.Configuration.UI_MODE_NIGHT_YES;
        Decor actionDecor = new Decor();
        actionDecor.radii[0] = 42f;
        AndroidGlass.update(action, actionDecor, true, 0xfffbfaf3, 2);
        check(actionDecor.androidGlass.active && action.optics[32] >= 3f && near(action.optics[28], light), "light button retains refraction and rim");
        checkLightGlass(action);

        View partial = view(200, 40);
        partial.rejectEnhance = true;
        Decor partialDecor = new Decor();
        AndroidGlass.update(partial, partialDecor, true, -1, 2);
        check(partialDecor.androidGlass.active && !partial.calls.contains("clear"), "optional enhance failure keeps glass");

        AndroidGlass.update(o, od, false, -1, 2);
        check(od.androidGlass == null && o.layout == null && o.attach == null, "recycle drops observers");
        o.resources.configuration.smallestScreenWidthDp = 600;
        AndroidGlass.update(o, od, true, -1, 2);
        check(od.androidGlass != null && od.androidGlass.active && AndroidGlass.provider(o) == AndroidGlass.Provider.HYPER_OS,
                "600dp foldable/tablet selects HyperOS provider and activates glass");
        o.resources.configuration.smallestScreenWidthDp = 840;
        o.width = 520;
        o.layout.onLayoutChange(o, 0, 0, 520, 40, 0, 0, 310, 40);
        check(od.androidGlass.active && o.calls.contains("size:520.0,40.0"), "unfolding/tablet resize preserves HyperOS glass");
        check(AndroidGlass.provider(null) == null && !XiaomiMaterial.supported(null), "null view safely rejected");
        system(null, 0, null, null);
        check(!XiaomiMaterial.supported(o) && AndroidGlass.provider(o) == null, "tablet still honors system blur off switch");
        system(null, null, null, null);

        View probe = view(200, 40);
        check("unsupported".equals(XiaomiMaterial.configure(new View(), false, 20f, false)) && probe.calls.isEmpty(), "unattached probe");
        check(XiaomiMaterial.configure(probe, false, 20f, true) == null && probe.calls.get(0).equals("window:true"), "probe can request pass-through");
    }

    private static void classic() {
        system(null, null, 0, null);
        View v = view(200, 40);
        check(!XiaomiMaterial.isBionicsActive(v) && !XiaomiMaterial.supportsGlass(v) && XiaomiMaterial.supported(v), "style 0 is classic blur");
        check(XiaomiMaterial.configure(v, false, 20f, false) == null, "classic applies");
        check(v.calls.equals(List.of("window:false", "background:1", "view:1", "blend:clear", "type:0", "radius:64", "enhance:4096,12288")),
                "classic order: " + v.calls);
        check(v.optics == null && count(v.calls, "size:") == 0 && v.glassWrites == 0, "classic never calls setMiGlass");
        system(null, null, null, "false");
        View b = view(200, 40);
        check(XiaomiMaterial.configure(b, true, 20f, false) == null && b.glassWrites == 0 && count(b.calls, "radius:64") == 1,
                "bionic property off falls back to blur");
        system(null, null, 1, null);
        check(XiaomiMaterial.isBionicsActive(b), "style 1 is bionics");
    }

    private static void disabled() {
        system(null, null, null, null);
        View live = view(200, 40);
        Decor ld = new Decor();
        AndroidGlass.update(live, ld, true, -1, 2);
        check(ld.androidGlass.active, "active before switch off");
        system(null, 0, null, null);
        live.layout.onLayoutChange(live, 0, 0, 200, 40, 0, 0, 199, 40);
        check(!ld.androidGlass.active && endsWith(live.calls, CLEAR), "system blur switch off restores opaque surface");
        Object[][] off = { { "false", null, null }, { null, 0, null }, { null, null, -1 } };
        for (Object[] state : off) {
            system((String) state[0], (Integer) state[1], (Integer) state[2], null);
            View v = view(200, 40);
            Decor d = new Decor();
            AndroidGlass.update(v, d, true, -1, 2);
            check(d.androidGlass == null && v.calls.isEmpty() && !XiaomiMaterial.supported(v)
                    && XiaomiMaterial.configure(v, false, 20f, false).equals("unsupported"), "disabled system binds nothing");
        }
        system(null, null, null, null);
    }

    private static void header() {
        system(null, null, null, null);
        View h = view(1080, 288);
        Decor d = new Decor();
        d.radii[0] = 0;
        AndroidGlass.update(h, d, true, 0, 10);
        for (int i = 0; i < 500; i++) AndroidGlass.update(h, d, true, 0, 10);
        check(d.androidGlass.hasHeaderBlur() && h.calls.equals(List.of("window:false", "background:1", "view:1", "blend:clear",
                "type:0", "btype:2", "gradblur:1")), "header binds once with zero radius: " + h.calls);
        check(h.gradientBlur.length == 6 && near(h.gradientBlur[2], 36f) && h.gradientBlur[5] == 0f && h.gradientBlur[4] == 288f
                && h.gradientBlur[0] == 0f && h.gradientBlur[1] == 0f && h.gradientBlur[3] == 0f, "progressive: top radius, clear bottom");
        check(h.glassWrites == 0 && noVivo(h.calls) && AndroidGlass.supportsHeaderBlur(AndroidGlass.Provider.HYPER_OS)
                && !AndroidGlass.supportsHeaderBlur(AndroidGlass.Provider.ORIGIN_OS), "no glass on header, vendors isolated");
        h.rejectGradientBlur = true;
        h.width++;
        AndroidGlass.update(h, d, true, 0, 10);
        check(!d.androidGlass.hasHeaderBlur() && endsWith(h.calls, CLEAR), "rejected gradient rolls back");
        h.rejectGradientBlur = false;
        h.rejectBlurType = true;
        h.width++;
        AndroidGlass.update(h, d, true, 0, 10);
        check(!d.androidGlass.hasHeaderBlur() && endsWith(h.calls, CLEAR), "rejected blur type rolls back");
        h.rejectBlurType = false;
        h.width++;
        AndroidGlass.update(h, d, true, 0, 10);
        check(d.androidGlass.hasHeaderBlur(), "recovers after rejection");
        system(null, null, 0, null);
        View classic = view(1080, 288);
        Decor cd = new Decor();
        cd.radii[0] = 0;
        AndroidGlass.update(classic, cd, true, 0, 10);
        check(cd.androidGlass.hasHeaderBlur() && classic.glassWrites == 0, "header works without soft glass");
        system(null, 0, null, null);
        View off = view(1080, 288);
        Decor od = new Decor();
        od.radii[0] = 0;
        AndroidGlass.update(off, od, true, 0, 10);
        check(od.androidGlass == null && off.calls.isEmpty(), "header respects system switch");
        View shell = view(200, 40);
        Decor sd = new Decor();
        sd.radii[0] = 0;
        system(null, null, null, null);
        AndroidGlass.update(shell, sd, true, -1, 2);
        check(sd.androidGlass != null && !sd.androidGlass.active, "non-header shell still needs a corner radius");
    }

    private static Box[] bar() {
        Box bar = new Box(), plate = bar.first = new Box(), lens = bar.last = new Box();
        bar.width = 480; bar.height = 96; bar.attached = true;
        for (Box child : new Box[] { plate, lens }) {
            child.parent = bar; child.pointerEvents = 1; child.attached = true;
            child.width = 116; child.height = 80; child.left = 8;
        }
        return new Box[] { bar, plate, lens };
    }

    private static void slider(int interval) {
        system(null, null, null, null);
        Box[] parts = bar();
        Box bar = parts[0], plate = parts[1], lens = parts[2];
        Decor decor = new Decor();
        AndroidGlass.update(bar, decor, true, -1, 6);
        GlassMotion motion = bar.glassMotion;
        Choreographer frames = Choreographer.getInstance();
        check(motion != null && lens.calls.isEmpty() && lens.glassWrites == 0 && !lens.clipToOutline, "idle tabs bind and allocate nothing");
        motion.touch(new MotionEvent(0, 66, 1, 100));
        check(lens.clipToOutline && count(lens.calls, "type:1") == 1 && lens.calls.get(lens.calls.size() - 2).equals("enhance:8192,12288")
                && lens.calls.contains("blur:4,8") && lens.calls.contains("size:116.0,80.0") && lens.glassWrites == 1, "press binds once with pill outline: " + lens.calls);
        check(lens.optics[32] == 1f && lens.optics[18] == 0f, "starts clear");
        frames.step(130);
        check(near(lens.optics[32], 2.6f) && near(lens.optics[18], .5f) && plate.opacity == .5f && lens.sx > 1 && lens.sy > lens.sx,
                "independent lens enters above the fading block");
        for (int t = 130 + interval; t < 900; t += interval) frames.step(t);
        check(near(lens.sx, 1.32f) && near(lens.sy, 1.35f) && plate.opacity == 0 && bar.sx == 1.03f, "slider and shell have independent scales");
        check(near(lens.optics[32], 4.2f) && lens.optics[18] == 1f && near(lens.optics[28], 1.15f) && near(lens.optics[24], .9f)
                && frames.pending == null, "held optics settle and sleep");
        int calls = lens.calls.size(), writes = lens.glassWrites;
        for (int t = 901; t <= 1400; t++) {
            motion.touch(new MotionEvent(2, 66 + (t - 900) % 300, 1, t));
            if (t % interval == 0) frames.step(t);
        }
        frames.step(1401);
        check(lens.calls.size() == calls && lens.glassWrites == writes && count(lens.calls, "type:1") == 1,
                "500 moves never rebind or recompute optics");
        check(lens.tx == 200 && plate.tx == lens.tx, "both layers translate");
        check(lens.sx > 1.32f && lens.sy < 1.35f, "horizontal speed stretches and compresses the lens");
        motion.touch(new MotionEvent(1, 266, 1, 1410));
        check(android.view.VelocityTracker.active == 0, "release recycles the velocity tracker immediately");
        plate.left = lens.left = 240;
        frames.step(1430);
        check(near(lens.optics[32], 2.6f) && lens.tx == plate.tx && lens.tx < 0, "halfway through refraction fade the slot update preserves position");
        frames.step(1450);
        check(lens.optics[32] == 1f && plate.opacity == 0, "40 ms refraction ends before block returns");
        frames.step(1590);
        check(plate.opacity == .5f, "80 ms delay and 200 ms restoration");
        frames.step(1690);
        check(plate.opacity == 1 && !lens.clipToOutline && endsWith(lens.calls, CLEAR), "retire optics and restore outline clip as soon as block is opaque");
        for (int t = 1690 + interval; t < 2600; t += interval) frames.step(t);
        check(plate.sx == 1 && plate.sy == 1 && lens.tx == 0 && frames.pending == null, "release clamps and sleeps");
        check(noVivo(lens.calls) && noVivo(bar.calls) && noVivo(plate.calls), "no vivo interface is touched");
        motion.touch(new MotionEvent(0, 298, 1, 2700));
        frames.step(2790);
        motion.reset();
        check(plate.opacity == 1 && !lens.clipToOutline && lens.sx == 1 && frames.pending == null && endsWith(lens.calls, CLEAR), "focus loss restores both layers");
        lens.rejectGlass = true;
        motion.touch(new MotionEvent(0, 298, 1, 3000));
        motion.touch(new MotionEvent(2, 66, 1, 3100));
        frames.step(3110);
        check(plate.opacity == 1 && !lens.clipToOutline && plate.tx == -232 && decor.androidGlass.active && endsWith(lens.calls, CLEAR),
                "rejected lens preserves shell and drag");
        check(android.view.VelocityTracker.active == 0, "failure and focus loss recycle trackers");
        // Dark tab bar softens slider highlights while keeping full refraction.
        lens.rejectGlass = false;
        AndroidGlass.update(bar, decor, true, 0xff101010, 6);
        bar.glassMotion.touch(new MotionEvent(0, 66, 1, 4000));
        frames.step(4060);
        check(near(lens.optics[32], 4.2f) && near(lens.optics[28], .72f) && near(lens.optics[24], .65f), "dark slider softens rim light");
        bar.attach.onViewDetachedFromWindow(bar);
        check(frames.pending == null && bar.glassMotion == null && !lens.clipToOutline, "detach clears motion");
    }

    private static void sliderClassic() {
        system(null, null, 0, null);
        Box[] parts = bar();
        Box bar = parts[0], lens = parts[2];
        Decor decor = new Decor();
        AndroidGlass.update(bar, decor, true, -1, 6);
        check(!AndroidGlass.supportsSlider(AndroidGlass.Provider.HYPER_OS, bar) && decor.androidGlass.active, "classic mode has shell blur, no lens");
        bar.glassMotion.touch(new MotionEvent(0, 66, 1, 100));
        Choreographer.getInstance().step(160);
        check(lens.calls.isEmpty() && lens.glassWrites == 0, "classic mode never binds the lens");
        bar.attach.onViewDetachedFromWindow(bar);
        system(null, null, null, null);
    }
}
