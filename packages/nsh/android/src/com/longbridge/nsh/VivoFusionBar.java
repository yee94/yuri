package com.longbridge.nsh;

import android.animation.ValueAnimator;
import android.content.Context;
import android.view.View;
import java.lang.reflect.Method;
import java.util.Map;

/** Background only. Buttons, text, hit testing and focus remain in the NSH row above it. */
public final class VivoFusionBar extends View implements NshComponent {
    private final NshComponentContext events;
    private final Method enable, params;
    private final float[] shapes = new float[15];
    private final int[] location = new int[2];
    private final VivoContact contact = new VivoContact(this);
    private float pressX = -1;
    private final float density;
    private ValueAnimator animation;
    private boolean dark, joined, active, failed, disposed;
    private float titleWidth, progress;

    public static boolean install(NshView surface) {
        if (!VivoMaterial.supported()) return false;
        try {
            Method enable = View.class.getMethod("setLiquidFusionEnabled", int.class, boolean.class, boolean.class);
            Method params = View.class.getMethod("setLiquidFusionParams", float.class, int.class, float[].class);
            if (enable.getReturnType() != boolean.class || params.getReturnType() != boolean.class) return false;
            surface.registerComponent("yuri.vivo.fusion", events -> new VivoFusionBar(surface.getContext(), events, enable, params));
            return true;
        } catch (ReflectiveOperationException | SecurityException | LinkageError unavailable) { return false; }
    }

    private VivoFusionBar(Context context, NshComponentContext events, Method enable, Method params) {
        super(context);
        this.events = events;
        this.enable = enable;
        this.params = params;
        density = getResources().getDisplayMetrics().density;
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
        setWillNotDraw(false);
    }

    @Override public View view() { return this; }

    @Override public void setProp(String name, Object value) {
        switch (name) {
            case "dark" -> {
                boolean next = Boolean.TRUE.equals(value);
                if (next != dark) { dark = next; bind(); }
            }
            case "titleWidth" -> {
                titleWidth = value instanceof Number n ? n.floatValue() * density : 0;
                if (active) updateShapes();
            }
            case "pressX" -> {
                pressX = value instanceof Number n ? n.floatValue() * density : -1;
                boolean next = pressX >= 0;
                if (next != joined) { joined = next; animateJoin(); }
            }
        }
    }

    @Override protected void onAttachedToWindow() { super.onAttachedToWindow(); bind(); }
    @Override protected void onDetachedFromWindow() { release(); super.onDetachedFromWindow(); }
    @Override protected void onSizeChanged(int w, int h, int oldW, int oldH) { bind(); }
    @Override public void destroy() { disposed = true; release(); }

    private void bind() {
        release();
        if (failed || disposed || !isAttachedToWindow() || getWidth() <= 0 || getHeight() <= 0) return;
        if (!isHardwareAccelerated() || !VivoMaterial.apply(this, dark, getHeight() / 2f)) { fallback(); return; }
        active = true;
        try {
            if (!Boolean.TRUE.equals(enable.invoke(this, 1, true, true))) { fallback(); return; }
            progress = joined ? 1 : 0;
            updateShapes();
        } catch (ReflectiveOperationException | RuntimeException | LinkageError error) { fallback(); }
    }

    private void animateJoin() {
        if (!active) return;
        if (joined && ValueAnimator.areAnimatorsEnabled()) {
            getLocationInWindow(location);
            contact.down(Math.max(0, Math.min(getWidth(), pressX - location[0])), getHeight() * .5f, dark, false);
        } else contact.release();
        if (animation != null) animation.cancel();
        animation = ValueAnimator.ofFloat(progress, joined ? 1 : 0);
        animation.setDuration(joined ? 90 : 160);
        animation.addUpdateListener(a -> {
            progress = (float) a.getAnimatedValue();
            updateShapes();
        });
        animation.start();
    }

    private void updateShapes() {
        if (!active) return;
        float k = VivoFusionGeometry.layout(shapes, getWidth(), getHeight(), titleWidth, 9 * density, progress);
        try {
            if (k < 0 || !Boolean.TRUE.equals(params.invoke(this, k, titleWidth > 0 ? 3 : 2, shapes))) fallback();
        } catch (ReflectiveOperationException | RuntimeException | LinkageError error) { fallback(); }
    }

    private void fallback() {
        if (failed) return;
        failed = true;
        release();
        post(() -> { if (!disposed) events.emit("unavailable", Map.of()); });
    }

    private void release() {
        contact.release();
        if (animation != null) { animation.cancel(); animation = null; }
        if (!active) return;
        active = false;
        try { enable.invoke(this, 1, true, false); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) { /* still clear the material */ }
        VivoMaterial.clear(this);
    }
}
