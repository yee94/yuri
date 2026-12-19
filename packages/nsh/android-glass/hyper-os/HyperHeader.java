package com.longbridge.nsh;

import android.view.View;
import java.lang.reflect.Method;

/** HyperOS content-only gradient blur for headers: no solid mask, no glass rim. */
final class HyperHeader {
    private static final Method gradient = optional("setBackgroundGradientBlurParams", float[].class, int.class);

    private HyperHeader() {}

    private static Method optional(String name, Class<?>... types) {
        try {
            Method m = View.class.getMethod(name, types);
            return m.getReturnType() == void.class || m.getReturnType() == boolean.class ? m : null;
        } catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) { return null; }
    }

    static boolean supported() {
        XiaomiMaterial.Api api = XiaomiMaterial.api();
        return XiaomiMaterial.hasBlurApi() && api.blurType != null && gradient != null;
    }

    private static boolean call(View view, Method method, Object... args) {
        try { return !Boolean.FALSE.equals(method.invoke(view, args)); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError failure) { return false; }
    }

    private static void optionalCall(View view, Method method, Object... args) {
        if (method != null) call(view, method, args);
    }

    static boolean apply(View view) {
        if (view == null || !supported() || !XiaomiMaterial.supported(view) || !view.isHardwareAccelerated()) return false;
        int w = view.getWidth(), h = view.getHeight();
        if (w <= 0 || h <= 0) return false;
        XiaomiMaterial.Api api = XiaomiMaterial.api();
        float density = view.getResources().getDisplayMetrics().density;
        // Ease in: a soft, progressive blur rather than a hard frosted band.
        float radius = Math.min(18f * density, Math.min(h * .45f, 120f));
        optionalCall(view, api.pass, false);
        if (call(view, api.backgroundMode, 1)
                && call(view, api.viewMode, 1)
                && clearBlend(view, api)
                && materialOff(view, api)
                && call(view, api.blurType, 2)
                && call(view, gradient, new float[] { 0f, 0f, radius, 0f, (float) h, 0f }, 1)) return true;
        // The regular header fade stays visible if the ROM rejects any step.
        XiaomiMaterial.clear(view);
        return false;
    }

    private static boolean materialOff(View view, XiaomiMaterial.Api api) {
        optionalCall(view, api.material, 0);
        return true;
    }

    private static boolean clearBlend(View view, XiaomiMaterial.Api api) {
        optionalCall(view, api.clearBlend);
        return true;
    }
}
