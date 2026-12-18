package com.longbridge.nsh;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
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
            case "joined" -> {
                boolean next = Boolean.TRUE.equals(value);
                if (next != joined) { joined = next; animateJoin(); }
            }
        }
    }

    @Override protected void onAttachedToWindow() { super.onAttachedToWindow(); bind(); }
    @Override protected void onDetachedFromWindow() { release(); super.onDetachedFromWindow(); }
    @Override public void onVisibilityAggregated(boolean isVisible) {
        super.onVisibilityAggregated(isVisible);
        if (active) VivoMaterial.setSuppressed(this, !isVisible);
    }
    @Override protected void onSizeChanged(int w, int h, int oldW, int oldH) { bind(); }
    @Override public void destroy() { disposed = true; release(); }

    private void bind() {
        release();
        if (failed || disposed || !isAttachedToWindow() || getWidth() <= 0 || getHeight() <= 0) return;
        if (!isHardwareAccelerated() || !VivoMaterial.apply(this, dark, getHeight() / 2f)) { fallback(); return; }
        active = true;
        if (!isShown()) VivoMaterial.setSuppressed(this, true);
        try {
            if (!Boolean.TRUE.equals(enable.invoke(this, 1, true, true))) { fallback(); return; }
            progress = 0;
            updateShapes();
            if (joined) animateJoin();
            else if (dark) post(this::notifySeparated);
        } catch (ReflectiveOperationException | RuntimeException | LinkageError error) { fallback(); }
    }

    private void notifySeparated() {
        if (active && !disposed && !joined && progress == 0) events.emit("separated", Map.of());
    }

    private void animateJoin() {
        if (!active) return;
        stopAnimation();
        animation = ValueAnimator.ofFloat(progress, joined ? 1 : 0);
        animation.setDuration(joined ? 90 : 160);
        animation.addUpdateListener(a -> {
            progress = (float) a.getAnimatedValue();
            updateShapes();
        });
        if (!joined) animation.addListener(new AnimatorListenerAdapter() {
            @Override public void onAnimationEnd(Animator animator) { notifySeparated(); }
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

    private void stopAnimation() {
        if (animation == null) return;
        animation.removeAllListeners();
        animation.cancel();
        animation = null;
    }

    private void release() {
        stopAnimation();
        if (!active) return;
        active = false;
        try { enable.invoke(this, 1, true, false); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) { /* still clear the material */ }
        VivoMaterial.clear(this);
    }
}
