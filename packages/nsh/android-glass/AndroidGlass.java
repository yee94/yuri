package com.longbridge.nsh;

import android.graphics.Color;
import android.view.View;

/** Bound only to opted-in decorations. Never sample content or call the OEM API during draw. */
public final class AndroidGlass implements View.OnLayoutChangeListener, View.OnAttachStateChangeListener {
    public enum Provider {
        ORIGIN_OS(2, false) {
            boolean apply(View v, boolean dark, float r, boolean header) {
                return header ? VivoMaterial.applyHeader(v) : VivoMaterial.apply(v, dark, r);
            }
            void clear(View v) { VivoMaterial.clear(v); }
        },
        HYPER_OS(2, true) {
            boolean apply(View v, boolean dark, float r, boolean header) {
                return header ? XiaomiMaterial.applyHeader(v) : XiaomiMaterial.apply(v, dark, r);
            }
            void clear(View v) { XiaomiMaterial.clear(v); }
        };

        final int fillDivisor;
        final boolean clipOutline;
        Provider(int fillDivisor, boolean clipOutline) {
            this.fillDivisor = fillDivisor;
            this.clipOutline = clipOutline;
        }
        abstract boolean apply(View view, boolean dark, float radius, boolean header);
        abstract void clear(View view);
    }

    public static Provider provider(View view) {
        int width = view.getResources().getConfiguration().smallestScreenWidthDp;
        if (width <= 0 || width >= 600) return null;
        if (VivoMaterial.supported()) return Provider.ORIGIN_OS;
        if (XiaomiMaterial.supported(view)) return Provider.HYPER_OS;
        return null;
    }

    public static boolean supportsHeaderBlur(Provider provider) {
        if (provider == Provider.ORIGIN_OS) return OriginHeader.supported();
        if (provider == Provider.HYPER_OS) return HyperHeader.supported();
        return false;
    }

    public static boolean supportsSlider(Provider provider) {
        return supportsSlider(provider, null);
    }

    public static boolean supportsSlider(Provider provider, View view) {
        if (provider == Provider.ORIGIN_OS) return OriginSlider.supported();
        if (provider == Provider.HYPER_OS) return HyperSlider.supported(view);
        return false;
    }

    static GlassSlider createSlider(Provider provider, View view, boolean dark) {
        if (provider == Provider.ORIGIN_OS && OriginSlider.supported()) return new OriginSlider(dark);
        if (provider == Provider.HYPER_OS && HyperSlider.supported(view)) return new HyperSlider(dark);
        return null;
    }

    final Provider provider;
    private final Decor decor;
    private boolean dark;
    private int motionFlags;
    private GlassMotion motion;
    private int width, height;
    private float radius;
    boolean active;

    boolean hasHeaderBlur() { return active && motionFlags == 8; }

    private AndroidGlass(Decor decor, Provider provider) { this.decor = decor; this.provider = provider; }

    static void update(View view, Decor decor, boolean requested, int background, int flags) {
        AndroidGlass glass = decor.androidGlass;
        if (!requested) {
            if (glass != null) {
                view.removeOnLayoutChangeListener(glass);
                view.removeOnAttachStateChangeListener(glass);
                glass.reset(view);
                decor.androidGlass = null;
            }
            return;
        }
        if (glass == null) {
            Provider selected = provider(view);
            if (selected == null) return;
            decor.androidGlass = glass = new AndroidGlass(decor, selected);
            view.addOnLayoutChangeListener(glass);
            view.addOnAttachStateChangeListener(glass);
        }
        // Match the actual surface, including app theme overrides and dark media controls.
        boolean dark = Color.alpha(background) == 0
                ? (view.getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                    == android.content.res.Configuration.UI_MODE_NIGHT_YES
                : Color.luminance(background) < 0.18f;
        if (glass.motionFlags != (flags & 12)) glass.reset(view);
        if (glass.dark != dark) glass.width = 0;
        glass.motionFlags = flags & 12;
        glass.dark = dark;
        if (view.isAttachedToWindow()) glass.sync(view);
    }

    private void reset(View view) {
        if (motion != null) { motion.detach(); motion = null; }
        width = height = 0;
        if (active) {
            active = false;
            provider.clear(view);
            view.invalidate();
        }
    }

    private void sync(View view) {
        int w = view.getWidth(), h = view.getHeight();
        if (w <= 0 || h <= 0 || !view.isHardwareAccelerated()) {
            reset(view);
            return;
        }
        float r = Math.min(decor.radii[0], Math.min(w, h) / 2f);
        boolean header = motionFlags == 8;
        if (provider(view) != provider || (!header && provider.clipOutline && !(r > 0))) { reset(view); return; }
        if (width == w && height == h && radius == r) return;
        if (motion != null) { motion.detach(); motion = null; }
        boolean applied = provider.apply(view, dark, r, header);
        if (applied && (motionFlags & 4) != 0) motion = GlassMotion.attach(view, (motionFlags & 8) != 0, provider, dark);
        width = applied ? w : 0;
        height = applied ? h : 0;
        radius = r;
        if (active != applied) {
            active = applied;
            view.invalidate();
        }
    }

    @Override public void onViewAttachedToWindow(View v) { sync(v); }
    @Override public void onViewDetachedFromWindow(View v) { reset(v); }
    @Override public void onLayoutChange(View v, int l, int t, int r, int b, int ol, int ot, int or, int ob) {
        if (v.isAttachedToWindow()) sync(v);
    }
}
