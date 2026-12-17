package android.view;

public record MotionEvent(int getActionMasked, float getRawX, int getPointerCount, long getEventTime) {
    public float getX() { return getRawX; }
    public float getY() { return 0; }
    public static final int ACTION_DOWN = 0, ACTION_UP = 1, ACTION_MOVE = 2, ACTION_CANCEL = 3;
}
