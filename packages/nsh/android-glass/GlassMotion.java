package com.longbridge.nsh;

import android.animation.ValueAnimator;
import android.view.Choreographer;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;

/** Transform an existing material surface. These two opt-in views have no other transform owner. */
final class GlassMotion implements Choreographer.FrameCallback, View.OnLayoutChangeListener {
    private static final double DECAY = .55 * Math.sqrt(800);
    private static final double FREQUENCY = Math.sqrt(800 - DECAY * DECAY);
    private final Choreographer frames = Choreographer.getInstance();
    private final Box owner;
    private final View surface;
    private final GlassSlider slider;
    private final boolean originSlider;
    private final float dragLimit, shellDragLimit, pressScale;
    private final Spring translation = new Spring(), press = new Spring();
    private boolean tracking, scheduled;
    private float downX, downY;
    private View plate;
    private final Spring selection = new Spring();
    private boolean sliding;
    private boolean chasing;
    private boolean watchingLayout;
    private View lens;
    private int initialLeft;
    private float grabOffset;
    private float lastMoveX, dragVelocity;
    private long lastMoveTime;
    private long tapRelease, settleAt;
    private long lastFrame;
    private ViewGroup unclippedParent;
    private boolean ownerClipChildren, ownerClipToPadding, parentClipChildren, parentClipToPadding;

    static GlassMotion attach(View view, boolean editor, AndroidGlass.Provider provider, boolean dark) {
        // Only the plate behind the editor scales. Its parent owns touch delivery.
        if (!(view instanceof Box box)) return null;
        Box owner = box;
        if (editor) {
            if (!(view.getParent() instanceof Box parent)) return null;
            owner = parent;
        }
        if (owner.glassMotion != null) return null;
        GlassSlider slider = editor ? null : AndroidGlass.createSlider(provider, view, dark);
        return owner.glassMotion = new GlassMotion(owner, view, editor, slider);
    }

    private GlassMotion(Box owner, View surface, boolean editor, GlassSlider slider) {
        this.owner = owner;
        this.surface = surface;
        this.slider = slider;
        this.originSlider = slider instanceof OriginSlider;
        dragLimit = editor ? 0 : 4 * surface.getResources().getDisplayMetrics().density;
        // OriginUI VBottomNavigationView keeps the outer dock steady while the inner liquid lens swells unclipped.
        shellDragLimit = originSlider ? 0 : dragLimit;
        pressScale = editor ? .015f : originSlider ? 0f : .03f;
        if (originSlider) {
            ownerClipChildren = owner.getClipChildren();
            ownerClipToPadding = owner.getClipToPadding();
            owner.setClipChildren(false);
            owner.setClipToPadding(false);
            if (owner.getParent() instanceof ViewGroup parent) {
                unclippedParent = parent;
                parentClipChildren = parent.getClipChildren();
                parentClipToPadding = parent.getClipToPadding();
                parent.setClipChildren(false);
                parent.setClipToPadding(false);
            }
        }
    }

    private float slotLeft(float x) {
        float inset = (surface.getHeight() - plate.getHeight()) * .5f;
        int width = plate.getWidth();
        int index = Math.max(0, (int) ((x - inset) / width));
        return Math.min(surface.getWidth() - inset - width, inset + index * width);
    }

    private float clampX(float left) {
        float inset = (surface.getHeight() - plate.getHeight()) * .5f;
        return Math.max(inset, Math.min(surface.getWidth() - inset - plate.getWidth(), left));
    }

    private void watchLayout() {
        if (watchingLayout || plate == null) return;
        watchingLayout = true;
        plate.addOnLayoutChangeListener(this);
        View top = owner.getChildAt(owner.getChildCount() - 1);
        if (top != plate && top instanceof Box box && box.pointerEvents == 1) {
            lens = top;
            lens.addOnLayoutChangeListener(this);
        }
    }

    private void unwatchLayout() {
        if (!watchingLayout) return;
        watchingLayout = false;
        if (plate != null) plate.removeOnLayoutChangeListener(this);
        if (lens != null) {
            lens.removeOnLayoutChangeListener(this);
            lens.setTranslationX(0);
            lens = null;
        }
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
            if (plate != null) {
                initialLeft = plate.getLeft();
                float localX = event.getX();
                int width = plate.getWidth();
                grabOffset = localX >= initialLeft && localX <= initialLeft + width ? localX - initialLeft : width * .5f;
                lastMoveX = localX;
                lastMoveTime = event.getEventTime();
                dragVelocity = 0;
                if (originSlider) {
                    selection.target = slotLeft(localX);
                    selection.value = redirect && plate == previous ? from : initialLeft;
                    selection.velocity = redirect && plate == previous ? speed : 0;
                    if (Math.abs(selection.target - initialLeft) > width * .5f || redirect) {
                        chasing = true;
                        tapRelease = event.getEventTime() + 150;
                        watchLayout();
                        plate.setTranslationX((float) selection.value - initialLeft);
                        if (lens != null) lens.setTranslationX((float) selection.value - lens.getLeft());
                    }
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
                    if (!sliding) {
                        if (chasing) {
                            grabOffset = Math.max(0f, Math.min(plate.getWidth(), event.getX() - (float) selection.value));
                            chasing = false;
                            tapRelease = 0;
                        } else {
                            watchLayout();
                        }
                        sliding = true;
                        lastMoveX = event.getX();
                        lastMoveTime = event.getEventTime();
                        dragVelocity = 0;
                    } else {
                        long dtMs = event.getEventTime() - lastMoveTime;
                        if (dtMs > 0) {
                            float inst = (event.getX() - lastMoveX) * 1000f / dtMs;
                            dragVelocity += .35f * (Math.max(-2400f, Math.min(2400f, inst)) - dragVelocity);
                            lastMoveX = event.getX();
                            lastMoveTime = event.getEventTime();
                        }
                    }
                    if (slider != null) slider.move(event);
                    selection.value = clampX(event.getX() - grabOffset);
                }
            }
            if (shellDragLimit != 0) {
                float t = Math.min(1, Math.abs(dx) / Math.max(1, surface.getWidth()));
                float target = Math.copySign(shellDragLimit * t * (2 - t), dx);
                if (translation.target == target && !sliding) return;
                translation.target = target;
            } else if (!sliding) return;
        } else {
            tracking = false;
            if (chasing && action == MotionEvent.ACTION_UP) {
                settleAt = event.getEventTime() + 280;
            } else if (sliding) {
                if (action == MotionEvent.ACTION_UP && plate != null) {
                    selection.target = slotLeft(event.getX());
                    selection.velocity = dragVelocity;
                    settleAt = event.getEventTime() + 280;
                } else {
                    selection.target = plate != null ? plate.getLeft() : 0;
                    selection.velocity = 0;
                    settleAt = 0;
                }
                if (slider != null) slider.release(event.getEventTime());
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
        boolean moving = shellDragLimit != 0 && translation.step(cos, sin, .25);
        boolean scaling = pressScale != 0 && press.step(cos, sin, .01);
        if (shellDragLimit != 0) surface.setTranslationX((float) translation.value);
        float x = plate == null ? 0 : plate.getLeft();
        if (chasing) {
            long ms = now / 1_000_000L;
            if (!tracking && tapRelease != 0 && ms >= tapRelease) {
                slider.release(ms);
                tapRelease = 0;
            }
            // A press can be consumed without committing a page change.
            if (settleAt != 0 && ms >= settleAt) selection.target = plate.getLeft();
            if (selection.value != selection.target || selection.velocity != 0) moving |= selection.chase(dt, !tracking);
            if (slider != null) slider.setClickVelocity((float) selection.velocity);
            moving |= !tracking && (tapRelease != 0 || (ms < settleAt && selection.target != plate.getLeft()));
            x = (float) selection.value;
            plate.setTranslationX(x - plate.getLeft());
        } else if (sliding) {
            long ms = now / 1_000_000L;
            if (tracking) {
                x = (float) selection.value;
                plate.setTranslationX(x - plate.getLeft());
            } else {
                if (settleAt != 0 && ms >= settleAt) selection.target = plate.getLeft();
                boolean moved = (selection.value != selection.target || selection.velocity != 0) && selection.chase(dt, true);
                if (slider != null) slider.setClickVelocity((float) selection.velocity);
                if (moved || (ms < settleAt && selection.target != plate.getLeft())) {
                    x = (float) selection.value;
                    plate.setTranslationX(x - plate.getLeft());
                    moving = true;
                } else {
                    plate.setTranslationX(0);
                    sliding = false;
                    settleAt = 0;
                }
            }
        }
        if (slider != null) moving |= slider.frame(now, x);
        if (pressScale != 0) {
            float scale = 1 + pressScale * (float) press.value;
            surface.setScaleX(scale);
            surface.setScaleY(scale);
        }
        lastFrame = moving || scaling ? now : 0;
        if (!tracking && lastFrame == 0) releasePlate();
        if (lastFrame != 0) schedule();
    }

    // Layout can commit the selected tab between the animation callback and drawing.
    // Keep the visual position local to the bar across both children's layout passes.
    @Override public void onLayoutChange(View v, int l, int t, int r, int b, int ol, int ot, int or, int ob) {
        if (!chasing && !sliding) return;
        if (v == plate && !tracking && l != initialLeft) selection.target = l;
        v.setTranslationX((float) selection.value - l);
    }

    private void releasePlate() {
        unwatchLayout();
        if ((chasing || sliding) && plate != null) plate.setTranslationX(0);
        chasing = sliding = false;
        tapRelease = settleAt = 0;
        dragVelocity = 0;
        selection.clear();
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
        if (shellDragLimit != 0) surface.setTranslationX(0);
        if (pressScale != 0) {
            surface.setScaleX(1);
            surface.setScaleY(1);
        }
    }

    void detach() {
        if (slider != null) slider.detach();
        reset();
        if (originSlider) {
            owner.setClipChildren(ownerClipChildren);
            owner.setClipToPadding(ownerClipToPadding);
            if (unclippedParent != null) {
                unclippedParent.setClipChildren(parentClipChildren);
                unclippedParent.setClipToPadding(parentClipToPadding);
                unclippedParent = null;
            }
        }
        if (owner.glassMotion == this) owner.glassMotion = null;
    }

    // Closed-form underdamped step preserves velocity across reversals and variable frame intervals.
    private static final class Spring {
        // OriginUI SliderAnimationParams: phase 1 (finger down) 0.5 s, phase 2 (release) 0.3 s, bounce = 0.
        private static final double TAP_FREQ_DOWN = 2 * Math.PI / Math.log(2) / .5;
        private static final double TAP_FREQ_UP = 2 * Math.PI / Math.log(2) / .3;
        float target;
        double value, velocity;
        boolean chase(double dt, boolean released) {
            double freq = released ? TAP_FREQ_UP : TAP_FREQ_DOWN;
            double delta = value - target;
            double k = velocity + freq * delta, decay = Math.exp(-freq * dt);
            value = target + (delta + k * dt) * decay;
            velocity = (velocity - freq * k * dt) * decay;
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
