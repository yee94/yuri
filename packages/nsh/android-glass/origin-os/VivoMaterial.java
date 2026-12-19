package com.longbridge.nsh;

import android.content.res.Configuration;
import android.content.res.Resources;
import android.graphics.RectF;
import android.os.Build;
import android.view.View;

import java.lang.reflect.Method;
import java.util.Locale;

final class VivoMaterial {
    private static final int STYLE_LIGHT = 409;
    private static final int STYLE_DARK = 411;
    // IVivoBlurRender.MATERIAL_TYPE_CONTENT. WINDOW_OR_CONTENT can sample the launcher.
    private static final int CONTENT_TYPE = 1;
    private static final int MIN_SDK = 36;
    private static final int TABLET_SMALLEST_WIDTH_DP = 600;

    private static final Object LOCK = new Object();
    private static boolean resolved;
    private static Method setMaterial;
    private static Method setMaterialRegion;
    private static Method blurRadius, refraction, iteration, clearMaterial;
    private static Method materialAlpha, innerLight, highLight;
    private static Method materialFps, forceUpdateBg, g2Style, updateSuppressed;
    static Method customize;

    private VivoMaterial() {}

    static boolean supported() {
        return resolve();
    }

    static boolean apply(View v, boolean dark, float radiusPx) {
        if (v == null || !resolve() || isTablet(v)) return false;
        int width = v.getWidth();
        int height = v.getHeight();
        if (width <= 0 || height <= 0) return false;
        float radius = clampRadius(radiusPx, width, height);
        try {
            if (Boolean.TRUE.equals(setMaterial.invoke(v, dark ? STYLE_DARK : STYLE_LIGHT, CONTENT_TYPE))
                    && !Boolean.FALSE.equals(setMaterialRegion.invoke(v, new RectF(0f, 0f, width, height), radius))) {
                // Keep the probe's binding order and align GPU cadence/passes with OriginUI native chrome.
                blurRadius.invoke(v, .024f);
                refraction.invoke(v, 120f, 32f);
                iteration.invoke(v, 3);
                applyOptional(g2Style, v, true);
                applyOptional(materialFps, v, 60, true);
                applyOptional(forceUpdateBg, v, false);
                // CONTENT routes this to setBlurAlpha. Fading it blends the original text with its refracted copy.
                applyOptional(materialAlpha, v, 1f);
                if (dark) {
                    applyOptional(innerLight, v, android.graphics.Color.WHITE, 0.14f, 0f, 1f, 1f, 2, 0.64f);
                    applyOptional(highLight, v, 0f, 0f, 1f, 1);
                }
                return true;
            }
        } catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) {
            // A partial material must not replace the normal Android paint.
        }
        clear(v);
        return false;
    }

    static boolean applyHeader(View view) {
        return resolve() && !isTablet(view) && OriginHeader.apply(view, setMaterial, setMaterialRegion);
    }

    /** OriginOS popup menu glass: uses verified 409/411 translucent glass with richer blur, deeper edge refraction and crisp rim. */
    static boolean applyMenu(View v, boolean dark, float radiusPx) {
        if (v == null || !resolve() || isTablet(v)) return false;
        int width = v.getWidth();
        int height = v.getHeight();
        if (width <= 0 || height <= 0) return false;
        float radius = clampRadius(radiusPx, width, height);
        try {
            if (Boolean.TRUE.equals(setMaterial.invoke(v, dark ? STYLE_DARK : STYLE_LIGHT, CONTENT_TYPE))
                    && !Boolean.FALSE.equals(setMaterialRegion.invoke(v, new RectF(0f, 0f, width, height), radius))) {
                blurRadius.invoke(v, .06f);
                refraction.invoke(v, 135f, 48f);
                iteration.invoke(v, 3);
                applyOptional(g2Style, v, true);
                applyOptional(materialFps, v, 60, true);
                applyOptional(forceUpdateBg, v, false);
                applyOptional(materialAlpha, v, 1f);
                if (dark) {
                    applyOptional(innerLight, v, android.graphics.Color.WHITE, 0.28f, 0f, 1f, 1f, 2, 0.5f);
                    applyOptional(highLight, v, 0f, 0f, 1f, 1);
                }
                return true;
            }
        } catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) {
            // A partial material must not replace the fallback menu paint.
        }
        clear(v);
        return false;
    }

    static boolean beginSlider(View view) {
        if (!resolve() || !view.isHardwareAccelerated()) return false;
        int w = view.getWidth(), h = view.getHeight();
        if (w <= 0 || h <= 0) return false;
        try {
            // OriginUI SliderMaterialStrategy uses CUSTOM, not the navigation shell preset.
            if (Boolean.TRUE.equals(setMaterial.invoke(view, 0, CONTENT_TYPE))
                    && !Boolean.FALSE.equals(setMaterialRegion.invoke(view, new RectF(0, 0, w, h), Math.min(w, h) * .5f))) {
                customize.invoke(view, 0f, 0f, 0, 0f, 1, 0, 0f, 1, 0, 0f, 0, 1f, 0);
                applyOptional(g2Style, view, true);
                applyOptional(materialFps, view, 60, true);
                applyOptional(materialAlpha, view, 1f);
                applyOptional(updateSuppressed, view, false);
                return true;
            }
        } catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) { /* retain the selection block */ }
        clear(view);
        return false;
    }

    static void configureHeader(View view, float alpha) {
        if (view == null || !resolve()) return;
        applyOptional(iteration, view, 3);
        applyOptional(materialFps, view, 60, true);
        setHeaderAlpha(view, alpha);
    }

    static void setHeaderAlpha(View view, float alpha) {
        if (view == null || !resolve()) return;
        float clamped = Math.max(0f, Math.min(1f, alpha));
        applyOptional(materialAlpha, view, clamped);
        applyOptional(updateSuppressed, view, clamped <= 0.01f);
    }

    static void setSliderActive(View view, boolean active) {
        if (view == null || !resolve()) return;
        applyOptional(materialAlpha, view, active ? 1f : 0f);
        applyOptional(updateSuppressed, view, !active);
    }

    static void setSuppressed(View view, boolean suppressed) {
        if (view == null || !resolve()) return;
        applyOptional(updateSuppressed, view, suppressed);
    }

    static Method optional(String name, Class<?>... types) {
        try { return View.class.getMethod(name, types); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) { return null; }
    }

    private static void applyOptional(Method method, View view, Object... args) {
        if (method == null) return;
        try { method.invoke(view, args); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) { /* retain the system preset */ }
    }

    static void clear(View v) {
        if (v == null || !resolve()) return;
        try { clearMaterial.invoke(v); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) { /* restore opaque paint */ }
    }

    static void resetForTesting() {
        synchronized (LOCK) {
            resolved = false;
            setMaterial = null;
            setMaterialRegion = null;
        }
    }

    private static float clampRadius(float radiusPx, int width, int height) {
        if (Float.isNaN(radiusPx) || radiusPx <= 0f) return 0f;
        return Math.min(radiusPx, Math.min(width, height) / 2f);
    }

    private static boolean isTablet(View v) {
        try {
            Resources resources = v.getResources();
            Configuration configuration = resources == null ? null : resources.getConfiguration();
            if (configuration == null) return true;
            return configuration.smallestScreenWidthDp >= TABLET_SMALLEST_WIDTH_DP;
        } catch (RuntimeException e) {
            return true;
        }
    }

    private static boolean resolve() {
        synchronized (LOCK) {
            if (resolved) return setMaterial != null && setMaterialRegion != null;
            resolved = true;
            if (!isEligibleDevice()) return false;
            try {
                Method material = View.class.getMethod("setMaterial", int.class, int.class);
                Method region = View.class.getMethod("setMaterialRegion", RectF.class, float.class);
                if (material.getReturnType() != boolean.class) return false;
                clearMaterial = View.class.getMethod("clearMaterial");
                blurRadius = View.class.getMethod("setMaterialBlurRadius", float.class);
                refraction = View.class.getMethod("setGlassEffectCustomized", float.class, float.class);
                iteration = View.class.getMethod("chooseMaterialBlurIteration", int.class);
                materialAlpha = optional("setMaterialAlpha", float.class);
                customize = optional("setMaterialCustomized", float.class, float.class,
                        int.class, float.class, int.class, int.class, float.class, int.class,
                        int.class, float.class, int.class, float.class, int.class);
                innerLight = optional("setGlassEffectInnerStrokeLight", int.class, float.class, float.class,
                        float.class, float.class, int.class, float.class);
                highLight = optional("setGlassEffectHighInnerStrokeLight", float.class, float.class, float.class, int.class);
                materialFps = optional("setMaterialFPS", int.class, boolean.class);
                forceUpdateBg = optional("setMaterialForceUpdateBg", boolean.class);
                g2Style = optional("enableMaterialG2Style", boolean.class);
                updateSuppressed = optional("setMaterialUpdateSuppressed", boolean.class);
                setMaterial = material;
                setMaterialRegion = region;
                return true;
            } catch (ReflectiveOperationException | RuntimeException | LinkageError e) {
                setMaterial = null;
                setMaterialRegion = null;
                return false;
            }
        }
    }

    private static boolean isEligibleDevice() {
        if (Build.VERSION.SDK_INT < MIN_SDK) return false;
        if (!"vivo".equalsIgnoreCase(Build.BRAND)) return false;
        return !containsIqoo(Build.MANUFACTURER) && !containsIqoo(Build.MODEL) && !containsIqoo(Build.BRAND);
    }

    private static boolean containsIqoo(String value) {
        return value != null && value.toLowerCase(Locale.ROOT).contains("iqoo");
    }

}
