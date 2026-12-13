package com.longbridge.nsh;

import android.graphics.Color;
import android.view.View;

/** Bound only to opted-in decorations. Never sample content or call the OEM API during draw. */
final class AndroidGlass implements View.OnLayoutChangeListener, View.OnAttachStateChangeListener {
    private final Decor decor;
    private boolean dark;
    private int width, height;
    private float radius;
    boolean active;

    final boolean xiaomi;
    private AndroidGlass(Decor decor, boolean xiaomi) { this.decor = decor; this.xiaomi = xiaomi; }

    static void update(View view, Decor decor, boolean requested, int background) {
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
            boolean xiaomi = XiaomiMaterial.supported(view);
            if (!xiaomi && !VivoMaterial.supported()) return;
            decor.androidGlass = glass = new AndroidGlass(decor, xiaomi);
            view.addOnLayoutChangeListener(glass);
            view.addOnAttachStateChangeListener(glass);
        }
        // Match the actual surface, including app theme overrides and dark media controls.
        boolean dark = Color.alpha(background) == 0
                ? (view.getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                    == android.content.res.Configuration.UI_MODE_NIGHT_YES
                : Color.luminance(background) < 0.18f;
        if (glass.dark != dark) glass.width = 0;
        glass.dark = dark;
        if (view.isAttachedToWindow()) glass.sync(view);
    }

    private void reset(View view) {
        width = height = 0;
        if (active) {
            active = false;
            if (xiaomi) XiaomiMaterial.clear(view); else VivoMaterial.clear(view);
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
        if (width == w && height == h && radius == r) return;
        if (xiaomi && (!(r > 0) || !XiaomiMaterial.supported(view))) { reset(view); return; }
        boolean applied = xiaomi ? XiaomiMaterial.apply(view, dark, r) : VivoMaterial.apply(view, dark, r);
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
