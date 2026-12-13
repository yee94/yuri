package com.longbridge.nsh;

import android.animation.ValueAnimator;
import android.view.Choreographer;
import android.view.MotionEvent;
import android.view.View;

/** Transform an existing material surface. These two opt-in views have no other transform owner. */
final class GlassMotion implements Choreographer.FrameCallback {
    private static final double DECAY = .55 * Math.sqrt(800);
    private static final double FREQUENCY = Math.sqrt(800 - DECAY * DECAY);
    private final Choreographer frames = Choreographer.getInstance();
    private final Box owner;
    private final View surface;
    private final OriginSlider slider;
    private final float dragLimit, pressScale;
    private final Spring translation = new Spring(), press = new Spring();
    private boolean tracking, scheduled;
    private float downX, downY;
    private View plate;
    private final Spring selection = new Spring();
    private boolean sliding;
    private long lastFrame;

    static GlassMotion attach(View view, boolean editor, AndroidGlass.Provider provider, boolean dark) {
        // Only the plate behind the editor scales. Its parent owns touch delivery.
        if (!(view instanceof Box box)) return null;
        Box owner = box;
        if (editor) {
            if (!(view.getParent() instanceof Box parent)) return null;
            owner = parent;
        }
        if (owner.glassMotion != null) return null;
        OriginSlider slider = !editor && AndroidGlass.supportsSlider(provider) ? new OriginSlider(dark) : null;
        return owner.glassMotion = new GlassMotion(owner, view, editor, slider);
    }

    private GlassMotion(Box owner, View surface, boolean editor, OriginSlider slider) {
        this.owner = owner;
        this.surface = surface;
        this.slider = slider;
        dragLimit = editor ? 0 : 4 * surface.getResources().getDisplayMetrics().density;
        pressScale = editor ? .015f : .03f;
    }

    void touch(MotionEvent event) {
        int action = event.getActionMasked();
        if (action == MotionEvent.ACTION_DOWN) {
            if (slider != null) slider.reset();
            releasePlate();
            if (!ValueAnimator.areAnimatorsEnabled()) { reset(); return; }
            tracking = true;
            downX = event.getRawX();
            downY = event.getY();
            // The tab strip's first child is its non-interactive selection plate.
            if (dragLimit != 0 && owner.getChildAt(0) instanceof Box child && child.pointerEvents == 1
                    && child.getWidth() > 0) plate = child;
            if (slider != null) slider.begin(owner, plate, event);
            translation.target = 0;
            press.target = 1;
        } else if (!tracking) return;
        else if (action == MotionEvent.ACTION_MOVE && event.getPointerCount() == 1) {
            if (dragLimit == 0) return;
            float dx = event.getRawX() - downX;
            if (plate != null) {
                float dy = Math.abs(event.getY() - downY);
                if (!sliding && dy > dragLimit * 2.5f && dy >= Math.abs(dx)) {
                    if (slider != null) slider.reset();
                    plate = null;
                } else if (sliding || (Math.abs(dx) > dragLimit * 1.25f && Math.abs(dx) > dy)) {
                    sliding = true;
                    if (slider != null) slider.move(event);
                    float inset = (surface.getHeight() - plate.getHeight()) * .5f;
                    selection.value = Math.max(inset, Math.min(surface.getWidth() - inset - plate.getWidth(),
                            event.getX() - plate.getWidth() * .5f));
                }
            }
            float t = Math.min(1, Math.abs(dx) / Math.max(1, surface.getWidth()));
            float target = Math.copySign(dragLimit * t * (2 - t), dx);
            if (translation.target == target && !sliding) return;
            translation.target = target;
        } else {
            tracking = false;
            if (slider != null) slider.release(event.getEventTime());
            if (!sliding && slider == null) plate = null;
            translation.target = press.target = 0;
        }
        if (lastFrame == 0) lastFrame = event.getEventTime() * 1_000_000L;
        schedule();
    }

    private void schedule() {
        if (scheduled) return;
        scheduled = true;
        frames.postFrameCallback(this);
    }

    @Override public void doFrame(long now) {
        scheduled = false;
        if (!surface.isAttachedToWindow() || !surface.isShown()) { reset(); return; }
        double dt = lastFrame == 0 ? 0 : Math.max(0, (now - lastFrame) * 1e-9);
        double decay = Math.exp(-DECAY * dt), cos = decay * Math.cos(FREQUENCY * dt);
        double sin = decay * Math.sin(FREQUENCY * dt) / FREQUENCY;
        boolean moving = translation.step(cos, sin, .25);
        boolean scaling = press.step(cos, sin, .01);
        if (dragLimit != 0) surface.setTranslationX((float) translation.value);
        float x = plate == null ? 0 : plate.getLeft();
        if (sliding) {
            selection.target = plate.getLeft();
            if (tracking || selection.step(cos, sin, .25)) {
                x = (float) selection.value;
                plate.setTranslationX(x - plate.getLeft());
                moving |= !tracking;
            } else {
                plate.setTranslationX(0);
                sliding = false;
            }
        }
        if (slider != null) moving |= slider.frame(now, x);
        float scale = 1 + pressScale * (float) press.value;
        surface.setScaleX(scale);
        surface.setScaleY(scale);
        lastFrame = moving || scaling ? now : 0;
        if (!tracking && lastFrame == 0) releasePlate();
        if (lastFrame != 0) schedule();
    }

    private void releasePlate() {
        if (sliding) plate.setTranslationX(0);
        selection.clear();
        sliding = false;
        plate = null;
    }

    void reset() {
        if (slider != null) slider.reset();
        releasePlate();
        if (scheduled) frames.removeFrameCallback(this);
        scheduled = tracking = false;
        lastFrame = 0;
        translation.clear();
        press.clear();
        if (dragLimit != 0) surface.setTranslationX(0);
        surface.setScaleX(1);
        surface.setScaleY(1);
    }

    void detach() {
        reset();
        if (owner.glassMotion == this) owner.glassMotion = null;
    }

    // Closed-form underdamped step preserves velocity across reversals and variable frame intervals.
    private static final class Spring {
        float target;
        double value, velocity;
        boolean step(double cos, double sin, double epsilon) {
            double delta = value - target;
            value = target + delta * cos + (velocity + DECAY * delta) * sin;
            velocity = velocity * cos - (800 * delta + DECAY * velocity) * sin;
            if (Math.abs(value - target) > epsilon || Math.abs(velocity) > 20 * epsilon) return true;
            value = target;
            velocity = 0;
            return false;
        }
        void clear() { target = 0; value = velocity = 0; }
    }
}
