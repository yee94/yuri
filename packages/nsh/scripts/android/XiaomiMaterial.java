package com.longbridge.nsh;

import android.os.Build;
import android.view.View;
import java.lang.reflect.Method;

/** HyperOS soft glass. Only ordinary public reflection on our own views. */
public final class XiaomiMaterial {
    private static final class Api {
        final Method pass = method("setPassWindowBlurEnabled", boolean.class);
        final Method viewMode = method("setMiViewBlurMode", int.class);
        final Method backgroundMode = method("setMiBackgroundBlurMode", int.class);
        final Method radius = method("setMiBackgroundBlurRadius", int.class);
        final Method material = method("setMiViewMaterialType", int.class);
        final Method size = method("setMiGlassSdfMaxSize", float.class, float.class);
        final Method blur = method("setMiGlassBlurRadius", int.class, int.class);
        final Method glass = method("setMiGlass", float[].class);

        Api() throws ReflectiveOperationException {}
        private static Method method(String name, Class<?>... types) throws ReflectiveOperationException {
            Method m = View.class.getMethod(name, types);
            if (m.getReturnType() != void.class && m.getReturnType() != boolean.class) throw new NoSuchMethodException(name);
            return m;
        }
    }

    private static final Api API = resolve();
    private XiaomiMaterial() {}

    private static Api resolve() {
        if (!("Xiaomi".equalsIgnoreCase(Build.BRAND) || "Redmi".equalsIgnoreCase(Build.BRAND)
                || "POCO".equalsIgnoreCase(Build.BRAND))) return null;
        try { return new Api(); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) { return null; }
    }

    public static boolean supported(View view) {
        if (API == null) return false;
        int width = view.getResources().getConfiguration().smallestScreenWidthDp;
        return width > 0 && width < 600;
    }

    // HyperLight SOFT_GLASS_API.md §3.5 slot order. Keep directional highlights low,
    // neutral brightness, and limit the optical edge to the actual corner radius.
    private static float[] optics(boolean dark, float edge) {
        return new float[] {
            .67f,.16f,.09f,0,.24f,1.1f,0,.3f,.6f,1,
            .03f,1,1,1,dark ? .025f : .08f,.2f,.3f,1,1,edge,
            3.8f,edge,800,1,.25f,-.4f,.6f,-.8f,dark ? .12f : .28f,.08f,
            .8f,1.15f,1.5f,1,0,0,0,0,0,0,0,0
        };
    }

    private static boolean call(View view, Method method, Object... args) {
        try { return !Boolean.FALSE.equals(method.invoke(view, args)); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError failure) { return false; }
    }

    static boolean apply(View view, boolean dark, float radius) {
        return configure(view, dark, radius, false) == null;
    }

    // A separate diagnostic APK also tests the system-window path. Yuri never enables it.
    static String configure(View view, boolean dark, float radius, boolean passWindow) {
        if (!supported(view) || !view.isHardwareAccelerated() || !view.isAttachedToWindow()) return "unsupported";
        int w = view.getWidth(), h = view.getHeight();
        if (w <= 0 || h <= 0 || !(radius > 0)) return "bounds";
        float edge = Math.min(36f, Math.min(radius, Math.min(w, h) * .25f));
        Method step;
        if (call(view, step = API.pass, passWindow)
                && call(view, step = API.viewMode, 1)
                && call(view, step = API.backgroundMode, 1)
                && call(view, step = API.radius, 12)
                && call(view, step = API.material, 1)
                && call(view, step = API.size, (float) w, (float) h)
                && call(view, step = API.blur, 2, 12)
                && call(view, step = API.glass, optics(dark, edge))) return null;
        clear(view);
        return step.getName();
    }

    static void clear(View view) {
        if (API == null) return;
        call(view, API.material, 0);
        call(view, API.blur, 0, 0);
        call(view, API.radius, 0);
        call(view, API.backgroundMode, 0);
        call(view, API.viewMode, 0);
        call(view, API.pass, false);
    }
}
