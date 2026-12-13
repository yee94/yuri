package com.longbridge.nsh;

import android.os.Build;
import android.view.View;
import android.view.MotionEvent;

final class Box extends View {
    int pointerEvents;
    VivoGlass vivoPlate;
}

final class Decor {
    VivoGlass vivoGlass;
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
        float[] shapes = new float[15];
        check(VivoFusionGeometry.layout(shapes, 324, 42, 200, 9, 0) == 0, "resting header");
        check(shapes[2] == 42 && shapes[5] == 62 && shapes[7] == 262 && shapes[10] == 282 && shapes[12] == 324, "three aligned controls");
        for (float phase : new float[]{.5f, 1, .5f, 0}) {
            float k = VivoFusionGeometry.layout(shapes, 324, 42, 200, 9, phase);
            check(k >= 0 && shapes[2] <= shapes[5] && shapes[7] <= shapes[10] && shapes[5] + shapes[7] == 324, "centered during reversal");
        }
        check(VivoFusionGeometry.layout(shapes, 324, 44, 0, 9, 1) == 9 && shapes[2] == shapes[5], "search joins at focus");
        check(shapes[10] == 0 && shapes[12] == 0 && shapes[14] == 0, "clear unused third shape");
        check(VivoFusionGeometry.layout(shapes, 324, 44, 0, 9, 0) == 0 && shapes[5] == 53, "search separates at blur");
        check(VivoFusionGeometry.layout(shapes, 240, 42, 200, 9, 0) < 0, "reject overlapping header");
        reset();
        check(VivoMaterial.supported(), "vivo phone on Android 16 supported");

        View light = view(200, 100);
        check(VivoMaterial.apply(light, false, 20f), "light apply succeeds");
        check(light.calls.equals(java.util.List.of("material:409,1", "region:200.0x100.0,r=20.0",
                "blur:0.001", "glass:140.0,60.0", "iteration:4")), "probe D sequence and content source");

        View dark = view(200, 100);
        check(VivoMaterial.apply(dark, true, 20f), "dark apply succeeds");
        check(dark.calls.get(0).equals("material:411,1"), "dark style 411");
        check(light.alpha == 1 && light.edge == 1 && light.highlight == 1, "light preset unchanged");
        check(dark.alpha == .65f && dark.edge == .12f && dark.highlight == 0, "subdued dark material");
        View partial = view(200, 100);
        partial.alphaThrows = true;
        check(VivoMaterial.apply(partial, true, 20f) && partial.edge == .12f && !partial.calls.contains("clear"), "optional alpha failure preserves glass and edge control");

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
        check(!VivoMaterial.apply(tablet, false, 10f) && tablet.calls.isEmpty(), "tablet excluded");
        View phone = view(200, 100);
        phone.resources.configuration.smallestScreenWidthDp = 599;
        check(VivoMaterial.apply(phone, false, 10f), "599dp still phone");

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
        VivoGlass.update(bar, decor, true, -1, true);
        check(!decor.vivoGlass.active && bar.calls.isEmpty(), "wait for attachment");
        bar.attached = true;
        bar.attach.onViewAttachedToWindow(bar);
        check(decor.vivoGlass.active && bar.calls.size() == 5, "activate on attach");
        decor.vivoGlass.touch(MotionEvent.ACTION_DOWN, 12, 24);
        check(bar.shaping && bar.lit && bar.scale > 1 && bar.glowX < 0, "press controls the native material");
        float start = bar.shapeLeft;
        for (int i = 0; i < 500; i++) decor.vivoGlass.touch(MotionEvent.ACTION_MOVE, 13, 25);
        check(bar.updates == 1, "stationary press does not resubmit glow");
        decor.vivoGlass.touch(MotionEvent.ACTION_MOVE, 300, 24);
        check(bar.glowX > 0 && bar.shapeLeft > start, "touch follows the bar");
        decor.vivoGlass.touch(MotionEvent.ACTION_UP, 300, 24);
        check(!bar.shaping && !bar.lit && bar.scale == 1 && bar.shapeLeft == 0, "release resets geometry and light");
        android.animation.ValueAnimator.enabled = false;
        decor.vivoGlass.touch(MotionEvent.ACTION_DOWN, 12, 24);
        check(!bar.lit && !bar.shaping && bar.scale == 1, "reduced motion leaves material at rest");
        android.animation.ValueAnimator.enabled = true;
        bar.refuseShape = true;
        decor.vivoGlass.touch(MotionEvent.ACTION_DOWN, 12, 24);
        check(!bar.shaping && bar.lit && decor.vivoGlass.active, "refused shape preserves light and material");
        decor.vivoGlass.touch(MotionEvent.ACTION_CANCEL, 0, 0);
        check(!bar.lit && bar.scale == 1, "gesture cancellation resets material");
        Box plate = new Box(), parent = new Box();
        plate.parent = parent;
        plate.pointerEvents = 1;
        plate.width = 300;
        plate.height = 90;
        plate.attached = true;
        Decor editor = new Decor();
        VivoGlass.update(plate, editor, true, -1, true);
        parent.vivoPlate.touch(MotionEvent.ACTION_DOWN, 120, 40);
        check(plate.lit && !plate.shaping, "editor plate follows parent without changing outline");
        plate.attach.onViewDetachedFromWindow(plate);
        check(parent.vivoPlate == null && !plate.lit && plate.scale == 1, "detach unlinks editor and clears contact");
        plate.rejectLight = true;
        plate.attach.onViewAttachedToWindow(plate);
        parent.vivoPlate.touch(MotionEvent.ACTION_DOWN, 120, 40);
        check(!plate.lit && plate.scale > 1 && editor.vivoGlass.active, "optional glow failure is isolated");
        parent.vivoPlate.touch(MotionEvent.ACTION_MOVE, -1, 40);
        check(plate.scale == 1, "moving outside releases the plate");
        for (int i = 0; i < 500; i++) {
            VivoGlass.update(bar, decor, true, -1, true);
            bar.layout.onLayoutChange(bar, 0, i, 320, i + 48, 0, i - 1, 320, i + 47);
        }
        check(bar.calls.size() == 5, "scrolling and unchanged styles do not reapply");
        VivoGlass.update(bar, decor, true, 0xff000000, true);
        check(bar.calls.get(5).equals("material:411,1"), "dark app theme");
        bar.height = 36;
        bar.layout.onLayoutChange(bar, 0, 0, 320, 36, 0, 0, 320, 48);
        check(bar.calls.get(11).endsWith("36.0,r=18.0"), "resize refreshes bounds");
        bar.regionThrows = true;
        decor.radii[0] = 12;
        VivoGlass.update(bar, decor, true, 0xff000000, true);
        check(!decor.vivoGlass.active, "failed geometry restores fallback");
        bar.regionThrows = false;
        bar.iterationThrows = true;
        VivoGlass.update(bar, decor, true, 0xff000000, true);
        check(!decor.vivoGlass.active && bar.calls.get(bar.calls.size()-1).equals("clear"), "iteration failure rolls back");
        bar.iterationThrows = false;
        VivoGlass.update(bar, decor, true, 0xff000000, true);
        check(decor.vivoGlass.active, "same-size recovery after a failed preset");
        bar.attach.onViewDetachedFromWindow(bar);
        bar.attach.onViewAttachedToWindow(bar);
        check(decor.vivoGlass.active, "reattach retries");
        VivoGlass.update(bar, decor, false, -1, false);
        check(bar.layout == null && bar.attach == null && decor.vivoGlass == null
                && bar.calls.get(bar.calls.size() - 1).equals("clear"), "recycling drops material and observers");
        System.out.println("VivoMaterialTest passed (" + checks + " checks)");
    }
}
