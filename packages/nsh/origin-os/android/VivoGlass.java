package com.longbridge.nsh;

import android.graphics.Color;
import android.view.View;

/** Bound only to opted-in decorations. Never sample content or call the OEM API during draw. */
final class VivoGlass implements View.OnLayoutChangeListener, View.OnAttachStateChangeListener {
    private final Decor decor;
    private boolean dark;
    private int motionFlags;
    private VivoMotion motion;
    private int width, height;
    private float radius;
    boolean active;

    boolean hasHeaderBlur() { return active && motionFlags == 8; }

    private VivoGlass(Decor decor) { this.decor = decor; }

    static void update(View view, Decor decor, boolean requested, int background, int flags) {
        VivoGlass glass = decor.vivoGlass;
        if (!requested) {
            if (glass != null) {
                view.removeOnLayoutChangeListener(glass);
                view.removeOnAttachStateChangeListener(glass);
                glass.reset(view);
                decor.vivoGlass = null;
            }
            return;
        }
        if (glass == null) {
            if (!VivoMaterial.supported()) return;
            decor.vivoGlass = glass = new VivoGlass(decor);
            view.addOnLayoutChangeListener(glass);
            view.addOnAttachStateChangeListener(glass);
        }
        // Match the actual surface, including app theme overrides and dark media controls.
        boolean dark = Color.alpha(background) == 0
                ? (view.getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                    == android.content.res.Configuration.UI_MODE_NIGHT_YES
                : Color.luminance(background) < 0.18f;
        if (glass.dark != dark || glass.motionFlags != (flags & 12)) glass.width = 0;
        glass.motionFlags = flags & 12;
        glass.dark = dark;
        if (view.isAttachedToWindow()) glass.sync(view);
    }

    private void reset(View view) {
        if (motion != null) { motion.detach(); motion = null; }
        width = height = 0;
        if (active) {
            active = false;
            VivoMaterial.clear(view);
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
        if (motion != null) { motion.detach(); motion = null; }
        boolean applied = motionFlags == 8 ? VivoMaterial.applyHeader(view) : VivoMaterial.apply(view, dark, r);
        if (applied && (motionFlags & 4) != 0) motion = VivoMotion.attach(view, (motionFlags & 8) != 0);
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
