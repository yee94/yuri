package com.longbridge.nsh;

import android.os.Build;
import android.view.View;
import java.lang.reflect.Method;

/** HyperOS native blur and soft glass. Only ordinary public reflection on our own views. */
public final class XiaomiMaterial {
    static final class Api {
        // Classic blur, required on every supported HyperOS phone.
        final Method viewMode = method("setMiViewBlurMode", int.class);
        final Method backgroundMode = method("setMiBackgroundBlurMode", int.class);
        final Method radius = method("setMiBackgroundBlurRadius", int.class);
        // Optional refinements.
        final Method pass = optional("setPassWindowBlurEnabled", boolean.class);
        final Method clearBlend = optional("clearMiBackgroundBlendColor");
        final Method enhance = optional("setMiBackgroundBlurEnhanceFlag", int.class, int.class);
        final Method blurType = optional("setMiBackgroundBlurType", int.class);
        // HyperOS 4 Bionics soft glass.
        final Method material = optional("setMiViewMaterialType", int.class);
        final Method size = optional("setMiGlassSdfMaxSize", float.class, float.class);
        final Method blur = optional("setMiGlassBlurRadius", int.class, int.class);
        final Method glass = optional("setMiGlass", float[].class);
        final boolean hasGlass = material != null && size != null && blur != null && glass != null;

        Api() throws ReflectiveOperationException {}
        private static Method method(String name, Class<?>... types) throws ReflectiveOperationException {
            Method m = View.class.getMethod(name, types);
            if (m.getReturnType() != void.class && m.getReturnType() != boolean.class) throw new NoSuchMethodException(name);
            return m;
        }
        private static Method optional(String name, Class<?>... types) {
            try { return method(name, types); }
            catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) { return null; }
        }
    }

    private static final int ENHANCE_MASK = 12288, ENHANCE_GLASS = 8192, ENHANCE_BLUR = 4096;
    private static final long STATE_TTL_NANOS = 3_000_000_000L;
    private static final int UNSET = Integer.MIN_VALUE;

    private static final Api API = resolve();
    private XiaomiMaterial() {}

    private static Api resolve() {
        if (!("Xiaomi".equalsIgnoreCase(Build.BRAND) || "Redmi".equalsIgnoreCase(Build.BRAND)
                || "POCO".equalsIgnoreCase(Build.BRAND))) return null;
        try { return new Api(); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) { return null; }
    }

    static Api api() { return API; }

    static boolean hasBlurApi() { return API != null; }

    static boolean hasGlassApi() { return API != null && API.hasGlass; }

    /** Cached system switches. Read at most once per TTL, never per frame. */
    private static final class State {
        String blurSupported, bionicSupported;
        int blurEnable = UNSET, materialStyle = UNSET;
    }

    private static final Object LOCK = new Object();
    private static State state;
    private static long stateAt;
    private static State forced;

    private static State state(View view) {
        synchronized (LOCK) {
            if (forced != null) return forced;
            long now = System.nanoTime();
            if (state != null && now - stateAt < STATE_TTL_NANOS) return state;
            State next = new State();
            Object context = context(view);
            next.blurSupported = property("persist.sys.background_blur_supported");
            next.bionicSupported = property("persist.sys.bionic_material_supported");
            next.blurEnable = setting(context, "background_blur_enable");
            next.materialStyle = setting(context, "material_style");
            state = next;
            stateAt = now;
            return next;
        }
    }

    private static final Method PROP_GET = findStatic("android.os.SystemProperties", "get", String.class);
    private static final Method SECURE_INT = findSettingsInt("android.provider.Settings$Secure");
    private static final Method SYSTEM_INT = findSettingsInt("android.provider.Settings$System");
    private static final Method VIEW_CONTEXT = findMethod(View.class, "getContext");

    private static Method findStatic(String type, String name, Class<?>... params) {
        try { return Class.forName(type).getMethod(name, params); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) { return null; }
    }

    private static Method findSettingsInt(String type) {
        try {
            Class<?> resolver = Class.forName("android.content.ContentResolver");
            return Class.forName(type).getMethod("getInt", resolver, String.class, int.class);
        } catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) { return null; }
    }

    private static Method findMethod(Class<?> type, String name, Class<?>... params) {
        try { return type.getMethod(name, params); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) { return null; }
    }

    private static Object context(View view) {
        if (VIEW_CONTEXT == null) return null;
        try { return VIEW_CONTEXT.invoke(view); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) { return null; }
    }

    private static String property(String key) {
        if (PROP_GET == null) return null;
        try {
            Object value = PROP_GET.invoke(null, key);
            return value == null || value.toString().isEmpty() ? null : value.toString();
        } catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) { return null; }
    }

    // Secure first, then System; an absent key stays UNSET, which counts as not disabled.
    private static int setting(Object context, String key) {
        if (context == null || (SECURE_INT == null && SYSTEM_INT == null)) return UNSET;
        try {
            Object resolver = context.getClass().getMethod("getContentResolver").invoke(context);
            if (resolver == null) return UNSET;
            if (SECURE_INT != null) {
                int value = (Integer) SECURE_INT.invoke(null, resolver, key, UNSET);
                if (value != UNSET) return value;
            }
            if (SYSTEM_INT != null) {
                int value = (Integer) SYSTEM_INT.invoke(null, resolver, key, UNSET);
                if (value != UNSET) return value;
            }
        } catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) { /* not disabled */ }
        return UNSET;
    }

    private static boolean systemEnabled(View view) {
        State s = state(view);
        return !"false".equalsIgnoreCase(s.blurSupported) && s.blurEnable != 0 && s.materialStyle != -1;
    }

    static boolean isBionicsActive(View view) {
        if (API == null || !API.hasGlass) return false;
        State s = state(view);
        return !"false".equalsIgnoreCase(s.bionicSupported) && s.materialStyle != 0 && s.materialStyle != -1;
    }

    public static boolean supported(View view) {
        if (API == null) return false;
        int width = view.getResources().getConfiguration().smallestScreenWidthDp;
        return width > 0 && width < 600 && systemEnabled(view);
    }

    static boolean supportsGlass(View view) {
        if (view == null) return hasGlassApi();
        return supported(view) && isBionicsActive(view);
    }

    static void resetForTesting() {
        synchronized (LOCK) { state = null; forced = null; stateAt = 0; }
    }

    /** Pin the system switches. Pass null / UNSET-like values as "not set". */
    static void setSystemStateForTesting(String blurSupported, Integer blurEnable, Integer materialStyle, String bionicSupported) {
        State s = new State();
        s.blurSupported = blurSupported;
        s.bionicSupported = bionicSupported;
        s.blurEnable = blurEnable == null ? UNSET : blurEnable;
        s.materialStyle = materialStyle == null ? UNSET : materialStyle;
        synchronized (LOCK) { forced = s; }
    }

    private static int clamp(int v, int lo, int hi) { return Math.max(lo, Math.min(hi, v)); }

    // HyperLight SOFT_GLASS_API.md §3.4 slot order. Keep the refraction and rim light
    // visible, but stay readable on the 50% theme surface that Decor paints underneath.
    static float[] optics(boolean dark, float edge, float thickness) {
        return new float[] {
            .67f,.16f,.09f,0f,.24f,dark ? 1.25f : 1.35f,dark ? 0f : -.02f,dark ? .15f : .18f,.6f,1f,
            .03f,1f,1f,1f,dark ? 0f : .06f,dark ? 0f : .08f,dark ? 0f : .12f,1f,1f,edge,
            3.8f,thickness,800f,1.15f,dark ? .55f : .85f,-.4f,.6f,-.8f,dark ? .65f : 1.15f,dark ? .32f : .55f,
            .8f,1.15f,3.2f,1.5f,dark ? .08f : 0f,0f,0f,0f,0f,0f,0f,0f
        };
    }

    private static boolean call(View view, Method method, Object... args) {
        try { return !Boolean.FALSE.equals(method.invoke(view, args)); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError failure) { return false; }
    }

    private static void optional(View view, Method method, Object... args) {
        if (method != null) call(view, method, args);
    }

    static boolean apply(View view, boolean dark, float radius) {
        return configure(view, dark, radius, false) == null;
    }

    /** Elevated menu surface: richer Bionics soft-glass blur/refraction or stronger Classic blur. */
    static boolean applyMenu(View view, boolean dark, float radius) {
        if (!supported(view) || !view.isHardwareAccelerated() || !view.isAttachedToWindow()) return false;
        int w = view.getWidth(), h = view.getHeight();
        if (w <= 0 || h <= 0 || !(radius > 0)) return false;
        float density = view.getResources().getDisplayMetrics().density;
        optional(view, API.pass, false);
        if (isBionicsActive(view)) {
            int small = clamp(Math.round(20f * density), 28, 112), big = clamp(Math.round(48f * density), 56, 240);
            float[] params = new float[42];
            fillMenuOptics(params, dark, w, h, radius, density, 0f);
            if (call(view, API.backgroundMode, 1)
                    && call(view, API.viewMode, 1)
                    && blend(view)
                    && call(view, API.material, 1)
                    && call(view, API.size, (float) w, (float) h)
                    && call(view, API.blur, small, big)
                    && call(view, API.glass, params)) {
                optional(view, API.enhance, ENHANCE_GLASS, ENHANCE_MASK);
                return true;
            }
        } else {
            int bg = clamp(Math.round(36f * density), 48, 220);
            if (call(view, API.backgroundMode, 1)
                    && call(view, API.viewMode, 1)
                    && blend(view)
                    && (API.material == null || call(view, API.material, 0))
                    && call(view, API.radius, bg)) {
                optional(view, API.enhance, ENHANCE_BLUR, ENHANCE_MASK);
                return true;
            }
        }
        clear(view);
        return false;
    }

    /** Fill a reused 42-slot array for menu glass; energy in [0, 1] boosts refraction/rim during morph. */
    static void fillMenuOptics(float[] out, boolean dark, float w, float h, float radius, float density, float energy) {
        float edge = Math.min(28f * density, Math.min(radius, Math.min(w, h) * .45f));
        float thickness = Math.min(30f * density, Math.min(radius, Math.min(w, h) * .48f));
        float[] base = optics(dark, edge, thickness);
        System.arraycopy(base, 0, out, 0, 42);
        // Slightly fuller rim & optical shimmer while the menu expands or retracts.
        out[24] = base[24] + (dark ? .14f : .12f) * energy;
        out[28] = base[28] + (dark ? .22f : .18f) * energy;
        out[29] = base[29] + (dark ? .12f : .10f) * energy;
        out[32] = base[32] + .65f * energy;
    }

    /** Update live SDF bounds and 42-slot optics on an active Bionics morph plate. */
    static boolean updateMenuMorph(View view, boolean bionics, boolean dark, float w, float h,
            float radius, float[] params, float energy) {
        if (!bionics) return true;
        if (API == null || !API.hasGlass || params == null || params.length != 42 || w <= 0 || h <= 0) return false;
        float density = view.getResources().getDisplayMetrics().density;
        fillMenuOptics(params, dark, w, h, radius, density, energy);
        return call(view, API.size, w, h) && call(view, API.glass, params);
    }

    static boolean applyHeader(View view) {
        return HyperHeader.apply(view);
    }

    // A separate diagnostic APK also tests the system-window path. Yuri never enables it.
    static String configure(View view, boolean dark, float radius, boolean passWindow) {
        if (!supported(view) || !view.isHardwareAccelerated() || !view.isAttachedToWindow()) return "unsupported";
        int w = view.getWidth(), h = view.getHeight();
        if (w <= 0 || h <= 0 || !(radius > 0)) return "bounds";
        float density = view.getResources().getDisplayMetrics().density;
        Method step;
        optional(view, API.pass, passWindow);
        if (isBionicsActive(view)) {
            int small = clamp(Math.round(16f * density), 24, 96), big = clamp(Math.round(40f * density), 48, 220);
            float edge = Math.min(26f * density, Math.min(radius, Math.min(w, h) * .45f));
            float thickness = Math.min(28f * density, Math.min(radius, Math.min(w, h) * .48f));
            if (call(view, step = API.backgroundMode, 1)
                    && call(view, step = API.viewMode, 1)
                    && blend(view)
                    && call(view, step = API.material, 1)
                    && call(view, step = API.size, (float) w, (float) h)
                    && call(view, step = API.blur, small, big)
                    && call(view, step = API.glass, optics(dark, edge, thickness))) {
                optional(view, API.enhance, ENHANCE_GLASS, ENHANCE_MASK);
                return null;
            }
        } else {
            int bg = clamp(Math.round(32f * density), 40, 200);
            if (call(view, step = API.backgroundMode, 1)
                    && call(view, step = API.viewMode, 1)
                    && blend(view)
                    && (API.material == null || call(view, step = API.material, 0))
                    && call(view, step = API.radius, bg)) {
                optional(view, API.enhance, ENHANCE_BLUR, ENHANCE_MASK);
                return null;
            }
        }
        clear(view);
        return step.getName();
    }

    private static boolean blend(View view) {
        optional(view, API.clearBlend);
        return true;
    }

    /** Bind the lens surface once on press. Optics arrive through updateSlider. */
    static boolean beginSlider(View view) {
        if (!supportsGlass(view) || !view.isHardwareAccelerated() || !view.isAttachedToWindow()) return false;
        int w = view.getWidth(), h = view.getHeight();
        if (w <= 0 || h <= 0) return false;
        float density = view.getResources().getDisplayMetrics().density;
        int small = clamp(Math.round(2f * density), 2, 8), big = clamp(Math.round(4f * density), 4, 16);
        optional(view, API.pass, false);
        if (call(view, API.backgroundMode, 1)
                && call(view, API.viewMode, 1)
                && blend(view)
                && call(view, API.material, 1)
                && call(view, API.size, (float) w, (float) h)
                && call(view, API.blur, small, big)) {
            optional(view, API.enhance, ENHANCE_GLASS, ENHANCE_MASK);
            return true;
        }
        clear(view);
        return false;
    }

    static boolean updateSlider(View view, float[] params) {
        return API != null && API.glass != null && params != null && params.length == 42 && call(view, API.glass, params);
    }

    static void clear(View view) {
        if (API == null) return;
        optional(view, API.material, 0);
        optional(view, API.blur, 0, 0);
        optional(view, API.enhance, 0, ENHANCE_MASK);
        optional(view, API.blurType, 0);
        optional(view, API.clearBlend);
        call(view, API.radius, 0);
        call(view, API.viewMode, 0);
        call(view, API.backgroundMode, 0);
        optional(view, API.pass, false);
    }
}
