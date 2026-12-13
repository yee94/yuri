package com.longbridge.nsh;

import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;

/**
 * HyperOS soft-glass lens for the tab bar. Same gesture geometry and timing as OriginSlider.
 * The system renders the glass; we only rewrite one reused 42-slot array while the lens fades.
 */
final class HyperSlider implements GlassSlider {
    private static final int OVERALL_ALPHA = 18, EDGE = 19, THICKNESS = 21, REFLECTION = 24, DIRECTIONAL = 28, OPPOSITE = 29, REFRACT = 32;
    private static final float PRESSED_IOR = 4.2f;

    // Clear lens: no curve mapping, no base fill, no darkening. Only refraction and rim light vary.
    private static final float[] TEMPLATE = {
        .67f,.16f,.09f,0f,0f,1.2f,0f,0f,.6f,1f,
        0f,1f,1f,1f,0f,0f,0f,1f,0f,0f,
        3.8f,0f,800f,1.15f,0f,-.4f,.6f,-.8f,0f,0f,
        .8f,1.15f,1f,1f,0f,0f,0f,0f,0f,0f,0f,0f
    };

    static boolean supported(View view) {
        return view == null ? XiaomiMaterial.hasGlassApi() : XiaomiMaterial.supportsGlass(view);
    }

    private final float pressedLight, pressedReflection;
    private final float[] params = new float[42];
    private View block, overlay;
    private long down, up, lastMove;
    private VelocityTracker tracker;
    private float density, velocity, stretch, material, refraction, releaseMaterial, releaseX, releaseY, releaseRefraction;
    private boolean failed, bound, hadClip;

    HyperSlider(boolean dark) {
        pressedLight = dark ? .72f : 1.15f;
        pressedReflection = dark ? .65f : .9f;
    }

    @Override public void begin(Box bar, View selection, MotionEvent e) {
        if (failed || selection == null || bar.getChildCount() < 3) return;
        View last = bar.getChildAt(bar.getChildCount() - 1);
        if (!(last instanceof Box lens) || lens.pointerEvents != 1 || last == selection
                || last.getWidth() != selection.getWidth() || last.getHeight() != selection.getHeight()) return;
        // HyperOS rounds setMiGlass using the View's hardware outline. The lens overlay has no glassEffect of its own.
        boolean prevClip = last.getClipToOutline();
        if (!prevClip) last.setClipToOutline(true);
        if (!XiaomiMaterial.beginSlider(last)) {
            if (!prevClip) last.setClipToOutline(false);
            failed = true;
            return;
        }
        overlay = last;
        hadClip = prevClip;
        bound = true;
        block = selection;
        down = lastMove = e.getEventTime();
        density = bar.getResources().getDisplayMetrics().density;
        System.arraycopy(TEMPLATE, 0, params, 0, params.length);
        float shortSide = Math.min(last.getWidth(), last.getHeight());
        params[EDGE] = Math.min(18f * density, shortSide * .4f);
        params[THICKNESS] = Math.min(20f * density, shortSide * .45f);
        tracker = VelocityTracker.obtain();
        tracker.addMovement(e);
        up = -1;
        material = refraction = -1;
        optics(0, 0);
    }

    @Override public void move(MotionEvent e) {
        if (tracker == null) return;
        tracker.addMovement(e);
        if (e.getEventTime() <= lastMove) return;
        tracker.computeCurrentVelocity(1000, 12000f);
        velocity += .15f * (tracker.getXVelocity() - velocity);
        float t = Math.min(1, Math.abs(velocity) / (density * 500f));
        stretch += .15f * (t * t * (3 - 2 * t) - stretch);
        lastMove = e.getEventTime();
    }

    @Override public void release(long time) {
        if (overlay == null) return;
        stopTracking();
        up = time;
        releaseMaterial = material;
        releaseRefraction = refraction;
        long age = Math.max(0, time - down);
        releaseX = press(age, .32f);
        releaseY = press(age, .35f);
    }

    private static final double PRESS_FREQ = 2 * Math.PI / Math.log(2) / .3;
    private static float press(long ms, float distance) {
        double t = ms * .001;
        return ms >= 300 ? distance : (float) (distance - (distance + (distance * PRESS_FREQ - 5) * t) * Math.exp(-PRESS_FREQ * t));
    }

    private static final Release X = new Release(2), Y = new Release(1.8);
    private static final class Release {
        final double decay, frequency;
        Release(double bounce) {
            double ratio = 1 / (1 + bounce), root = Math.sqrt(1 - ratio * ratio);
            decay = Math.log(ratio / (.001 * root));
            frequency = decay * root / ratio;
        }
        float value(double t, float distance) {
            return (float) (distance * Math.exp(-decay * t) * (Math.cos(frequency * t) + decay / frequency * Math.sin(frequency * t)));
        }
    }

    @Override public boolean frame(long now, float x) {
        if (overlay == null) return false;
        if (!overlay.isAttachedToWindow() || block.getParent() != overlay.getParent()) { reset(); return false; }
        long time = now / 1_000_000L;
        float sx, sy;
        boolean moving;
        if (up < 0) {
            long age = Math.max(0, time - down);
            float k = Math.min(1, age / 60f);
            optics(k, k);
            sx = press(age, .32f);
            sy = press(age, .35f);
            moving = age < 300;
        } else {
            long age = Math.max(0, time - up);
            if (age >= 1000) { reset(); return false; }
            if (age >= 280) clearOptics();
            else optics(releaseMaterial * Math.min(1, (280 - age) / 200f), releaseRefraction * Math.max(0, 1 - age / 40f));
            sx = X.value(age * .001, releaseX);
            sy = Y.value(age * .001, releaseY);
            moving = true;
        }
        if (overlay == null) return false;
        if (stretch != 0) {
            if (up >= 0 || time - lastMove >= 60) {
                velocity = 0;
                stretch *= .78f;
            }
            if (stretch < .001f) stretch = 0;
            moving |= stretch != 0;
        }
        float scaleX = (1 + sx) * (1 + .22f * stretch);
        float scaleY = (1 + sy) * (1 - .20f * stretch);
        if (bound) {
            overlay.setTranslationX(x - overlay.getLeft());
            overlay.setScaleX(scaleX);
            overlay.setScaleY(scaleY);
        }
        block.setScaleX(scaleX);
        block.setScaleY(scaleY);
        return moving;
    }

    // amount fades the glass and restores the block; lens drives refraction and rim light.
    private void optics(float amount, float lens) {
        if (!bound || (amount == material && lens == refraction)) return;
        params[OVERALL_ALPHA] = amount;
        params[REFRACT] = 1 + (PRESSED_IOR - 1) * lens;
        params[DIRECTIONAL] = pressedLight * lens;
        params[OPPOSITE] = pressedLight * .5f * lens;
        params[REFLECTION] = pressedReflection * lens;
        if (!XiaomiMaterial.updateSlider(overlay, params)) {
            failed = true;
            reset();
            return;
        }
        block.setAlpha(1 - amount);
        material = amount;
        refraction = lens;
    }

    private void clearOptics() {
        if (!bound) return;
        bound = false;
        XiaomiMaterial.clear(overlay);
        if (!hadClip) overlay.setClipToOutline(false);
        overlay.setTranslationX(0);
        overlay.setScaleX(1);
        overlay.setScaleY(1);
        block.setAlpha(1);
    }

    private void stopTracking() {
        if (tracker != null) tracker.recycle();
        tracker = null;
        velocity = 0;
    }

    @Override public void reset() {
        if (overlay == null) return;
        stopTracking();
        clearOptics();
        block.setScaleX(1);
        block.setScaleY(1);
        stretch = 0;
        overlay = block = null;
    }
}
