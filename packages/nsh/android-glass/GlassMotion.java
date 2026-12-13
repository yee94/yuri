package com.longbridge.nsh;

import android.animation.ValueAnimator;
import android.view.Choreographer;
import android.view.MotionEvent;
import android.view.View;

/** Transform an existing material surface. These two opt-in views have no other transform owner. */
final class GlassMotion implements Choreographer.FrameCallback, View.OnLayoutChangeListener {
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
    private boolean chasing;
    private View lens;
    private int initialLeft;
    private long tapRelease, settleAt;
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
            View previous = plate;
            double from = selection.value, speed = selection.velocity;
            boolean redirect = chasing || sliding;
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
            if (plate != null && slider instanceof OriginSlider) {
                initialLeft = plate.getLeft();
                float inset = (surface.getHeight() - plate.getHeight()) * .5f;
                int width = plate.getWidth();
                int index = Math.max(0, (int) ((event.getX() - inset) / width));
                selection.target = Math.min(surface.getWidth() - inset - width, inset + index * width);
                selection.value = redirect && plate == previous ? from : initialLeft;
                selection.velocity = redirect && plate == previous ? speed : 0;
                if (Math.abs(selection.target - initialLeft) > width * .5f || redirect) {
                    chasing = true;
                    tapRelease = event.getEventTime() + 150;
                    plate.addOnLayoutChangeListener(this);
                    View top = owner.getChildAt(owner.getChildCount() - 1);
                    if (top != plate && top instanceof Box box && box.pointerEvents == 1) {
                        lens = top;
                        lens.addOnLayoutChangeListener(this);
                    }
                    plate.setTranslationX((float) selection.value - initialLeft);
                    if (lens != null) lens.setTranslationX((float) selection.value - lens.getLeft());
                }
            }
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
                    releasePlate();
                } else if (sliding || (Math.abs(dx) > dragLimit * 1.25f && Math.abs(dx) > dy)) {
                    if (chasing) stopTap();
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
            if (chasing && action == MotionEvent.ACTION_UP) {
                settleAt = event.getEventTime() + 280;
            } else {
                if (chasing) {
                    selection.target = plate.getLeft();
                    tapRelease = 0;
                }
                if (slider != null) slider.release(event.getEventTime());
            }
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
        if (chasing) {
            long ms = now / 1_000_000L;
            if (!tracking && tapRelease != 0 && ms >= tapRelease) {
                slider.release(ms);
                tapRelease = 0;
            }
            // A press can be consumed without committing a page change.
            if (settleAt != 0 && ms >= settleAt) selection.target = plate.getLeft();
            if (selection.value != selection.target || selection.velocity != 0) moving |= selection.chase(dt);
            moving |= !tracking && (tapRelease != 0 || (ms < settleAt && selection.target != plate.getLeft()));
            x = (float) selection.value;
            plate.setTranslationX(x - plate.getLeft());
        } else if (sliding) {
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

    // Layout can commit the selected tab between the animation callback and drawing.
    // Keep the visual position local to the bar across both children's layout passes.
    @Override public void onLayoutChange(View v, int l, int t, int r, int b, int ol, int ot, int or, int ob) {
        if (!chasing) return;
        if (v == plate && !tracking && l != initialLeft) selection.target = l;
        v.setTranslationX((float) selection.value - l);
    }

    private void stopTap() {
        chasing = false;
        tapRelease = settleAt = 0;
        plate.removeOnLayoutChangeListener(this);
        if (lens != null) {
            lens.removeOnLayoutChangeListener(this);
            lens.setTranslationX(0);
            lens = null;
        }
        selection.velocity = 0;
    }

    private void releasePlate() {
        if (chasing) { stopTap(); plate.setTranslationX(0); }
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
        // OriginUI blockTranslateDuration1 = 0.5 s, bounce = 0 (critical damping).
        private static final double TAP_FREQ = 2 * Math.PI / Math.log(2) / .5;
        float target;
        double value, velocity;
        boolean chase(double dt) {
            double delta = value - target;
            double k = velocity + TAP_FREQ * delta, decay = Math.exp(-TAP_FREQ * dt);
            value = target + (delta + k * dt) * decay;
            velocity = (velocity - TAP_FREQ * k * dt) * decay;
            if (Math.abs(value - target) > .25 || Math.abs(velocity) > 5) return true;
            value = target;
            velocity = 0;
            return false;
        }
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
