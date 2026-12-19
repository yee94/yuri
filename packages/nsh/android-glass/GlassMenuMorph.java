package com.longbridge.nsh;

import android.animation.ValueAnimator;
import android.os.Build;
import android.view.Choreographer;
import android.view.View;
import android.view.ViewGroup;
import java.lang.reflect.Method;

/**
 * Shared native menu open transition driven directly on the NSH-owned popup View via a single
 * Choreographer clock. Never injects or removes unmanaged Views inside NSH's root Box, so a
 * dismissed menu can never leave a stale surface behind.
 */
public final class GlassMenuMorph {
    interface Session {
        boolean isMorphingOpen();
        void close();
        void abort();
    }

    private static volatile boolean enabled = true;
    private static Session active;
    private static boolean blurResolved;
    private static Method setRenderEffect, createBlurEffect;
    private static Object tileClamp;

    private GlassMenuMorph() {}

    public static void setEnabled(boolean value) { enabled = value; }
    static boolean enabled() { return enabled; }

    static boolean supported(AndroidGlass.Provider provider, View view) {
        if (provider == AndroidGlass.Provider.ORIGIN_OS) return OriginMenuMorph.supported();
        if (provider == AndroidGlass.Provider.HYPER_OS) return HyperMenuMorph.supported(view);
        return false;
    }

    static Session open(AndroidGlass.Provider provider, Box popup, boolean dark, float targetRadius,
            int background, Runnable onSettled) {
        if (!enabled || !ValueAnimator.areAnimatorsEnabled()) return null;
        if (!popup.hasAnchor || !popup.isAttachedToWindow() || !popup.isHardwareAccelerated()) return null;
        if (provider == AndroidGlass.Provider.ORIGIN_OS) return OriginMenuMorph.open(popup, dark, targetRadius, onSettled);
        if (provider == AndroidGlass.Provider.HYPER_OS) return HyperMenuMorph.open(popup, dark, targetRadius, background, onSettled);
        return null;
    }

    static void setActive(Session session) {
        if (active != null && active != session) active.abort();
        active = session;
    }

    static void clearActive(Session session) {
        if (active == session) active = null;
    }

    static void abortActive() {
        if (active != null) active.abort();
    }

    static void resetForTesting() {
        abortActive();
        enabled = true;
    }

    static boolean resolveAnchor(Box popup, ViewGroup root, float[] out) {
        float ax = popup.anchorX, ay = popup.anchorY, aw = popup.anchorW, ah = popup.anchorH;
        View anchor = popup.anchorView;
        if (anchor != null && anchor.isAttachedToWindow() && anchor.getWidth() > 0 && anchor.getHeight() > 0) {
            int[] rLoc = new int[2], aLoc = new int[2];
            root.getLocationInWindow(rLoc);
            anchor.getLocationInWindow(aLoc);
            if (rLoc[0] != 0 || rLoc[1] != 0 || aLoc[0] != 0 || aLoc[1] != 0) {
                ax = aLoc[0] - rLoc[0];
                ay = aLoc[1] - rLoc[1];
                aw = anchor.getWidth() * anchor.getScaleX();
                ah = anchor.getHeight() * anchor.getScaleY();
            }
        }
        if (aw <= 0f || ah <= 0f) return false;
        out[0] = ax; out[1] = ay; out[2] = aw; out[3] = ah;
        return true;
    }

    static boolean isCoveredButton(View anchor, float ax, float ay, float aw, float ah,
            float tx, float ty, float tw, float th, float density) {
        return anchor != null && aw <= 64f * density && ah <= 64f * density
                && ax < tx + tw && ax + aw > tx && ay < ty + th && ay + ah > ty;
    }

    interface OpticalPulse {
        void onEnergy(float energy);
    }

    /** Shared in-place spring expansion directly on the popup View (zero extra Views in root). */
    static Session openInPlace(Box popup, long openMs, float startScaleX, float startScaleY,
            float overshootZeta, Runnable onSettled) {
        return openInPlace(popup, openMs, startScaleX, startScaleY, overshootZeta, true, null, onSettled);
    }

    static Session openInPlace(Box popup, long openMs, float startScaleX, float startScaleY,
            float overshootZeta, OpticalPulse pulse, Runnable onSettled) {
        return openInPlace(popup, openMs, startScaleX, startScaleY, overshootZeta, true, pulse, onSettled);
    }

    static Session openInPlace(Box popup, long openMs, float startScaleX, float startScaleY,
            float overshootZeta, boolean contentBlur, OpticalPulse pulse, Runnable onSettled) {
        if (!(popup.getParent() instanceof ViewGroup root) || !root.isAttachedToWindow()) return null;
        int tw = popup.getWidth(), th = popup.getHeight();
        if (tw <= 0 || th <= 0) return null;
        float density = popup.getResources().getDisplayMetrics().density;
        if (density <= 0f) density = 1f;
        float[] anchorRect = new float[4];
        if (!resolveAnchor(popup, root, anchorRect)) return null;
        float ax = anchorRect[0], ay = anchorRect[1], aw = anchorRect[2], ah = anchorRect[3];
        float tx = popup.getLeft(), ty = popup.getTop();
        boolean cover = isCoveredButton(popup.anchorView, ax, ay, aw, ah, tx, ty, tw, th, density);
        float pivotX = clamp(ax + aw * 0.5f - tx, 0f, tw);
        float pivotY = clamp(ay + ah * 0.5f - ty, 0f, th);

        abortActive();
        InPlaceSession session = new InPlaceSession(popup, cover ? popup.anchorView : null,
                pivotX, pivotY, density, openMs, startScaleX, startScaleY, overshootZeta, contentBlur, pulse, onSettled);
        setActive(session);
        session.start();
        return session;
    }

    private static final class InPlaceSession implements Session, Choreographer.FrameCallback {
        private final View popup;
        private final View hiddenAnchor;
        private final float pivotX, pivotY, density, startScaleX, startScaleY, overshootZeta;
        private final long openMs;
        private final boolean contentBlur;
        private final OpticalPulse pulse;
        private final Runnable onSettled;
        private final Choreographer frames = Choreographer.getInstance();
        private boolean opening, finished, scheduled;
        private long startNanos;
        private float lastBlur = -1f;

        InPlaceSession(View popup, View hiddenAnchor, float pivotX, float pivotY, float density,
                long openMs, float startScaleX, float startScaleY, float overshootZeta,
                boolean contentBlur, OpticalPulse pulse, Runnable onSettled) {
            this.popup = popup;
            this.hiddenAnchor = hiddenAnchor;
            this.pivotX = pivotX;
            this.pivotY = pivotY;
            this.density = density;
            this.openMs = openMs;
            this.startScaleX = startScaleX;
            this.startScaleY = startScaleY;
            this.overshootZeta = overshootZeta;
            this.contentBlur = contentBlur;
            this.pulse = pulse;
            this.onSettled = onSettled;
        }

        void start() {
            opening = true;
            startNanos = 0L;
            popup.setPivotX(pivotX);
            popup.setPivotY(pivotY);
            applyFrame(0L);
            schedule();
        }

        @Override public boolean isMorphingOpen() { return opening && !finished; }

        @Override public void close() { abort(); }

        @Override public void abort() {
            if (finished) return;
            finished = true;
            opening = false;
            unschedule();
            clearPopupVisuals();
            if (hiddenAnchor != null) hiddenAnchor.setAlpha(1f);
            clearActive(this);
        }

        private void clearPopupVisuals() {
            popup.setScaleX(1f);
            popup.setScaleY(1f);
            popup.setAlpha(1f);
            if (lastBlur > 0f) {
                applyBlur(popup, 0f);
                lastBlur = 0f;
            }
        }

        private void schedule() {
            if (scheduled || finished) return;
            scheduled = true;
            frames.postFrameCallback(this);
        }

        private void unschedule() {
            if (!scheduled) return;
            scheduled = false;
            frames.removeFrameCallback(this);
        }

        @Override public void doFrame(long frameTimeNanos) {
            scheduled = false;
            if (finished || !opening) return;
            if (!popup.isAttachedToWindow()) {
                abort();
                return;
            }
            if (startNanos == 0L) startNanos = frameTimeNanos;
            long ms = Math.max(0L, (frameTimeNanos - startNanos) / 1_000_000L);
            if (ms >= openMs) {
                opening = false;
                clearPopupVisuals();
                if (pulse != null) pulse.onEnergy(0f);
                if (hiddenAnchor != null) hiddenAnchor.setAlpha(0f);
                if (onSettled != null) onSettled.run();
                return;
            }
            applyFrame(ms);
            schedule();
        }

        private void applyFrame(long ms) {
            float t = clamp(ms / (float) openMs, 0f, 1f);
            float sx = criticalSpring(t, 16.5f);
            float sy = bounceSpring(t, overshootZeta, 15.5f);
            popup.setScaleX(lerp(startScaleX, 1f, sx));
            popup.setScaleY(lerp(startScaleY, 1f, sy));
            popup.setAlpha(smoothstep(0f, contentBlur ? 110f : 75f, ms));
            if (hiddenAnchor != null) hiddenAnchor.setAlpha(1f - smoothstep(0f, 65f, ms));
            if (pulse != null) pulse.onEnergy((float) Math.sin(Math.PI * t));
            if (!contentBlur) return;
            float blurPx = (1f - smoothstep(10f, 130f, ms)) * (8f * density);
            if (blurPx < 0.5f) blurPx = 0f;
            if (Math.abs(blurPx - lastBlur) >= 0.5f || (blurPx == 0f && lastBlur != 0f)) {
                applyBlur(popup, blurPx);
                lastBlur = blurPx;
            }
        }
    }

    static void applyBlur(View view, float radiusPx) {
        if (Build.VERSION.SDK_INT < 31) return;
        if (!blurResolved) {
            blurResolved = true;
            try {
                Class<?> renderEffect = Class.forName("android.graphics.RenderEffect");
                Class<?> tileMode = Class.forName("android.graphics.Shader$TileMode");
                createBlurEffect = renderEffect.getMethod("createBlurEffect", float.class, float.class, tileMode);
                setRenderEffect = View.class.getMethod("setRenderEffect", renderEffect);
                tileClamp = tileMode.getField("CLAMP").get(null);
            } catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) {
                createBlurEffect = setRenderEffect = null;
            }
        }
        if (setRenderEffect == null || createBlurEffect == null || tileClamp == null) return;
        try {
            Object fx = radiusPx > 0f ? createBlurEffect.invoke(null, radiusPx, radiusPx, tileClamp) : null;
            setRenderEffect.invoke(view, fx);
        } catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) {}
    }

    static float clamp(float v, float lo, float hi) { return Math.max(lo, Math.min(hi, v)); }
    static float lerp(float a, float b, float t) { return a + (b - a) * t; }

    static float smoothstep(float edge0, float edge1, float x) {
        float t = clamp((x - edge0) / Math.max(1e-4f, edge1 - edge0), 0f, 1f);
        return t * t * (3f - 2f * t);
    }

    static float easeInOutCubic(float t) {
        return t < 0.5f ? 4f * t * t * t : 1f - (float) Math.pow(-2f * t + 2f, 3) * 0.5f;
    }

    /** Normalized critically damped spring on [0, 1] -> [0, 1]. */
    static float criticalSpring(float t, float omega) {
        if (t <= 0f) return 0f;
        if (t >= 1f) return 1f;
        double e = Math.exp(-omega * t) * (1.0 + omega * t);
        double end = Math.exp(-omega) * (1.0 + omega);
        return (float) ((1.0 - e) / Math.max(1e-6, 1.0 - end));
    }

    /** Normalized lightly underdamped spring on [0, 1] -> [0, 1] with gentle overshoot. */
    static float bounceSpring(float t, float zeta, float omega) {
        if (t <= 0f) return 0f;
        if (t >= 1f) return 1f;
        double wd = omega * Math.sqrt(1.0 - zeta * zeta);
        double decay = Math.exp(-zeta * omega * t);
        double val = 1.0 - decay * (Math.cos(wd * t) + (zeta * omega / wd) * Math.sin(wd * t));
        double endDecay = Math.exp(-zeta * omega);
        double end = 1.0 - endDecay * (Math.cos(wd) + (zeta * omega / wd) * Math.sin(wd));
        return (float) (val / Math.max(1e-6, end));
    }
}
