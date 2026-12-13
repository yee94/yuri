package com.longbridge.nsh;

import android.graphics.Color;
import android.view.View;

/** Bound only to opted-in decorations. Never sample content or call the OEM API during draw. */
final class VivoGlass implements View.OnLayoutChangeListener, View.OnAttachStateChangeListener {
    private final Decor decor;
    private final View view;
    private Box owner;
    private VivoContact contact;
    private boolean dark, interactive;
    private int width, height;
    private float radius;
    boolean active;

    private VivoGlass(View view, Decor decor) { this.view = view; this.decor = decor; }

    void touch(int action, float x, float y) {
        if (!active) return;
        if (action == android.view.MotionEvent.ACTION_DOWN) {
            if (contact != null) contact.release();
            if (!android.animation.ValueAnimator.areAnimatorsEnabled()) return;
            if (contact == null) contact = new VivoContact(view);
            contact.down(x, y, dark, interactive && owner == null);
        } else if (contact != null) {
            if (action == android.view.MotionEvent.ACTION_MOVE) contact.move(x, y);
            else contact.release();
        }
    }

    static void update(View view, Decor decor, boolean requested, int background, boolean interactive) {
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
            decor.vivoGlass = glass = new VivoGlass(view, decor);
            view.addOnLayoutChangeListener(glass);
            view.addOnAttachStateChangeListener(glass);
        }
        // Match the actual surface, including app theme overrides and dark media controls.
        boolean dark = Color.alpha(background) == 0
                ? (view.getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                    == android.content.res.Configuration.UI_MODE_NIGHT_YES
                : Color.luminance(background) < 0.18f;
        if (glass.dark != dark || glass.interactive != interactive) glass.width = 0;
        glass.interactive = interactive;
        glass.dark = dark;
        if (view.isAttachedToWindow()) glass.sync(view);
    }

    private void unlink() {
        if (contact != null) contact.release();
        if (owner != null && owner.vivoPlate == this) owner.vivoPlate = null;
        owner = null;
    }

    private void reset(View view) {
        unlink();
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
        unlink();
        boolean applied = VivoMaterial.apply(view, dark, r);
        // The editor's non-interactive plate fills its parent. The parent observes
        // touches without taking focus or intercepting input and selection gestures.
        if (applied && interactive && view instanceof Box box && box.pointerEvents == 1 && view.getParent() instanceof Box parent) {
            owner = parent;
            owner.vivoPlate = this;
        }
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
