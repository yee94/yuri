package android.view;

public record MotionEvent(int getActionMasked, float getRawX, int getPointerCount, long getEventTime) {
    public static final int ACTION_DOWN = 0, ACTION_UP = 1, ACTION_MOVE = 2, ACTION_CANCEL = 3;
}
