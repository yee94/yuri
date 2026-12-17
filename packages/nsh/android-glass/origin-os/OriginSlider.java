package com.longbridge.nsh;

import android.graphics.Color;
import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;
import java.lang.invoke.MethodHandle;
import java.lang.invoke.MethodHandles;
import java.lang.invoke.MethodType;

/** OriginUI VSlider geometry and SliderMaterialStrategy optics. Driven by the bar's frame clock. */
final class OriginSlider implements GlassSlider {
    private static final MethodHandle GLASS = setter("setGlassEffectCustomized", float.class, float.class);
    private static final MethodHandle LENS = setter("setGlassEffectLensRefraction", float.class);
    private static final MethodHandle DISPERSION = setter("setGlassEffectDispersion", float.class);
    private static final MethodHandle RIM = setter("setGlassEffectInnerStrokeLight", int.class, float.class,
            float.class, float.class, float.class, int.class, float.class);
    private static final MethodHandle HIGHLIGHT = setter("setGlassEffectHighInnerStrokeLight", float.class,
            float.class, float.class, int.class);

    private static MethodHandle setter(String name, Class<?>... args) {
        try { return MethodHandles.publicLookup().findVirtual(View.class, name, MethodType.methodType(void.class, args)); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError missing) { return null; }
    }

    static boolean supported() {
        return GLASS != null && LENS != null && DISPERSION != null && VivoMaterial.customize != null;
    }

    private boolean rimEnabled = RIM != null, highlightEnabled;
    private View block, overlay;
    private long down, up, lastMove;
    private VelocityTracker tracker;
    private float density, velocity, stretch, material, refraction, releaseMaterial, releaseX, releaseY, releaseRefraction;
    private boolean failed, bound;

    OriginSlider(boolean dark) {
        highlightEnabled = dark && HIGHLIGHT != null;
    }

    @Override public void begin(Box bar, View selection, MotionEvent e) {
        if (failed || selection == null || bar.getChildCount() < 3) return;
        View last = bar.getChildAt(bar.getChildCount() - 1);
        if (!(last instanceof Box lens) || lens.pointerEvents != 1 || last == selection
                || last.getWidth() != selection.getWidth() || last.getHeight() != selection.getHeight()) return;
        if (!VivoMaterial.beginSlider(last)) { failed = true; return; }
        overlay = last;
        bound = true;
        block = selection;
        down = lastMove = e.getEventTime();
        density = bar.getResources().getDisplayMetrics().density;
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
        // Horizontal specialization of the velocity projection (cos²=1, sin²=0).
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

    // OriginUI ConversionUtils: critical press, 0.3 s and initial velocity 5.
    private static final double PRESS_FREQ = 2 * Math.PI / Math.log(2) / .3;
    private static float press(long ms, float distance) {
        double t = ms * .001;
        return ms >= 300 ? distance : (float) (distance - (distance + (distance * PRESS_FREQ - 5) * t) * Math.exp(-PRESS_FREQ * t));
    }

    // One-second release, zero start velocity. Compute the coefficients once per axis.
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

    private void optics(float amount, float lens) {
        if (amount == material && lens == refraction) return;
        try {
            GLASS.invokeExact(overlay, 32f * lens, 38f * amount);
            // SliderMaterialStrategy writes the rim after each changed glass profile.
            // During ordinary translation the early return above skips all OEM calls.
            if (rimEnabled) {
                try { RIM.invokeExact(overlay, Color.WHITE, .79f * amount, .79f, -2f, 9f, 4, .32f); }
                catch (Exception | LinkageError rejected) { rimEnabled = false; }
            }
            if (highlightEnabled) {
                try { HIGHLIGHT.invokeExact(overlay, .45f * amount, .79f, 1f, 2); }
                catch (Exception | LinkageError rejected) { highlightEnabled = false; }
            }
            if (amount != material) DISPERSION.invokeExact(overlay, amount);
            if (lens != refraction) LENS.invokeExact(overlay, 48f * lens);
            block.setAlpha(1 - (rimEnabled ? 1f : .5f) * amount);
            material = amount;
            refraction = lens;
        } catch (Throwable error) {
            if (error instanceof Error fatal && !(fatal instanceof LinkageError)) throw fatal;
            failed = true;
            reset();
        }
    }

    private void clearOptics() {
        if (!bound) return;
        bound = false;
        VivoMaterial.clear(overlay);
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
