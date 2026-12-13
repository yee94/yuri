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
    private static final int STYLE_NONE = 0;
    private static final int CONTENT_TYPE = 2;
    private static final int MIN_SDK = 36;
    private static final int TABLET_SMALLEST_WIDTH_DP = 600;

    private static final Object LOCK = new Object();
    private static boolean resolved;
    private static Method setMaterial;
    private static Method setMaterialRegion;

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
        if (!invokeMaterial(v, dark ? STYLE_DARK : STYLE_LIGHT)) {
            clear(v);
            return false;
        }
        if (!invokeRegion(v, new RectF(0f, 0f, width, height), radius)) {
            clear(v);
            return false;
        }
        return true;
    }

    static void clear(View v) {
        if (v == null || !resolve()) return;
        invokeMaterial(v, STYLE_NONE);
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

    private static boolean invokeMaterial(View v, int style) {
        try {
            return Boolean.TRUE.equals(setMaterial.invoke(v, style, CONTENT_TYPE));
        } catch (ReflectiveOperationException | RuntimeException | LinkageError e) {
            return false;
        }
    }

    private static boolean invokeRegion(View v, RectF rect, float radius) {
        try {
            Object result = setMaterialRegion.invoke(v, rect, radius);
            return !Boolean.FALSE.equals(result);
        } catch (ReflectiveOperationException | RuntimeException | LinkageError e) {
            return false;
        }
    }
}
