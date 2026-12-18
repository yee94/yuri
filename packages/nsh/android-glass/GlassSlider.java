package com.longbridge.nsh;

import android.view.MotionEvent;
import android.view.View;

/** Vendor lens driven by the tab bar's single frame clock. */
interface GlassSlider {
    void begin(Box bar, View selection, MotionEvent e);
    void move(MotionEvent e);
    void release(long time);
    boolean frame(long now, float x);
    void reset();
    default void setClickVelocity(float pxPerSec) {}
    default void detach() { reset(); }
}
