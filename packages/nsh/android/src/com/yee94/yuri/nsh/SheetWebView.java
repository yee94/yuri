package com.yee94.yuri.nsh;

import android.content.Context;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewParent;
import android.webkit.WebView;

/**
 * WebView tailored for hosting HTML and GUI-plugin previews inside a swipeable
 * bottom sheet.
 *
 * - Downward drags starting inside the optional embedded header region are left
 *   to the parent sheet immediately (while taps still reach toolbar controls).
 * - Inside the scrollable body (including nested CSS overflow containers and
 *   embedded iframes), touches stay with the WebView while content can scroll
 *   or moves upward/horizontally, and release parent interception as soon as
 *   Chromium reports top-edge downward overscroll from a gesture that started
 *   at the top.
 */
final class SheetWebView extends WebView {
    private final float headerHeightPx;
    private final float edgeBackPx;
    private final int touchSlop;
    private final float maxHandoffDistancePx;

    private boolean inTouch;
    private boolean startedInHeader;
    private boolean handOffEligible;
    private boolean handedOff;
    private float downRawX;
    private float downRawY;
    private float lastRawY;

    SheetWebView(Context context, float headerHeightDp) {
        super(context);
        float density = context.getResources().getDisplayMetrics().density;
        headerHeightPx = Math.max(0f, headerHeightDp * density);
        edgeBackPx = 20f * density;
        touchSlop = ViewConfiguration.get(context).getScaledTouchSlop();
        maxHandoffDistancePx = Math.max(touchSlop * 4f, 88f * density);
        setOverScrollMode(View.OVER_SCROLL_NEVER);
    }

    @Override
    public boolean dispatchTouchEvent(MotionEvent event) {
        int action = event.getActionMasked();
        if (action == MotionEvent.ACTION_DOWN) {
            inTouch = true;
            handedOff = false;
            downRawX = event.getRawX();
            downRawY = event.getRawY();
            lastRawY = downRawY;
            startedInHeader = headerHeightPx > 0f && event.getY() <= headerHeightPx;
            boolean startedAtLeftEdge = downRawX <= edgeBackPx;
            handOffEligible = !startedInHeader && !startedAtLeftEdge && getScrollY() <= 0;
            ViewParent parent = getParent();
            if (parent != null) {
                parent.requestDisallowInterceptTouchEvent(!startedInHeader && !startedAtLeftEdge);
            }
        } else if (action == MotionEvent.ACTION_POINTER_DOWN) {
            handOffEligible = false;
            if (!handedOff) {
                ViewParent parent = getParent();
                if (parent != null) parent.requestDisallowInterceptTouchEvent(true);
            }
        } else if (action == MotionEvent.ACTION_MOVE && inTouch) {
            float rawX = event.getRawX();
            float rawY = event.getRawY();
            lastRawY = rawY;
            if (event.getPointerCount() > 1) {
                handOffEligible = false;
            } else if (handOffEligible && !handedOff) {
                float dx = rawX - downRawX;
                float dy = rawY - downRawY;
                if (dy < -touchSlop || (Math.abs(dx) > touchSlop && Math.abs(dx) > Math.abs(dy))) {
                    handOffEligible = false;
                }
            }
        } else if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
            inTouch = false;
            startedInHeader = false;
            handOffEligible = false;
            handedOff = false;
        }
        return super.dispatchTouchEvent(event);
    }

    @Override
    protected void onScrollChanged(int l, int t, int oldl, int oldt) {
        super.onScrollChanged(l, t, oldl, oldt);
        if (inTouch && t != oldt) {
            handOffEligible = false;
        }
    }

    @Override
    protected boolean overScrollBy(
            int deltaX,
            int deltaY,
            int scrollX,
            int scrollY,
            int scrollRangeX,
            int scrollRangeY,
            int maxOverScrollX,
            int maxOverScrollY,
            boolean isTouchEvent) {
        if (inTouch
                && handOffEligible
                && !handedOff
                && !startedInHeader
                && scrollY <= 0
                && deltaY < 0
                && Math.abs(deltaY) >= Math.abs(deltaX)) {
            float totalDy = lastRawY - downRawY;
            if (totalDy > 0f && totalDy <= maxHandoffDistancePx) {
                handedOff = true;
                ViewParent parent = getParent();
                if (parent != null) {
                    parent.requestDisallowInterceptTouchEvent(false);
                }
            }
        }
        return super.overScrollBy(deltaX, deltaY, scrollX, scrollY, scrollRangeX, scrollRangeY, 0, 0, isTouchEvent);
    }
}
