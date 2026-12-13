package com.longbridge.nsh;

import android.os.Build;
import android.view.View;

public final class XiaomiMaterialTest {
    private static void check(boolean ok, String label) {
        if (!ok) throw new AssertionError(label);
    }

    public static void main(String[] args) {
        Build.BRAND = args[0];
        check(!AndroidGlass.supportsSlider(AndroidGlass.Provider.HYPER_OS), "OriginOS lens is isolated");
        View v = new View();
        Decor d = new Decor();
        v.width = 200;
        v.height = 40;
        if (args.length > 1) {
            v.attached = true;
            AndroidGlass.update(v, d, true, -1, 2);
            check(!XiaomiMaterial.supported(v) && d.androidGlass == null && v.calls.isEmpty()
                    && v.attach == null && v.layout == null, "unsupported device must not bind or invoke OEM methods");
            System.out.println(Build.BRAND + " isolation passed");
            return;
        }
        AndroidGlass.update(v, d, true, -1, 2);
        check(v.calls.isEmpty(), "no calls before attach");
        v.attached = true;
        v.rejectGlass = true;
        v.attach.onViewAttachedToWindow(v);
        check(!d.androidGlass.active && v.calls.contains("type:0") && v.calls.contains("view:0"), "rejected optics restore opaque paint");
        v.rejectGlass = false;
        AndroidGlass.update(v, d, true, -1, 2);
        check(d.androidGlass.active && v.optics.length == 42 && v.optics[19] <= 20, "same bounds retry with valid geometry");
        int count = v.calls.size();
        v.layout.onLayoutChange(v, 1, 1, 201, 41, 0, 0, 200, 40);
        check(count == v.calls.size(), "translation does not resubmit glass");
        float light = v.optics[28];
        AndroidGlass.update(v, d, true, 0xff101010, 2);
        check(v.optics[28] < light, "dark theme reduces highlights");
        v.width = 310;
        AndroidGlass.update(v, d, true, -1, 2);
        check(v.calls.contains("size:310.0,40.0") && v.optics[28] == light, "resize and return to light");
        check(!v.calls.contains("window:true") && !v.calls.contains("material:409,1"), "no window pass or vivo path");
        AndroidGlass.update(v, d, false, -1, 2);
        check(d.androidGlass == null && v.layout == null && v.attach == null && v.calls.get(v.calls.size()-1).equals("window:false"), "recycle clears modes");
        v.resources.configuration.smallestScreenWidthDp = 600;
        AndroidGlass.update(v, d, true, -1, 2);
        check(d.androidGlass == null, "tablet excluded");
        System.out.println(Build.BRAND + " material checks passed");
    }
}
