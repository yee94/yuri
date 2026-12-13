package android.view;

public final class VelocityTracker {
    public static int active;
    private MotionEvent previous, current;
    private float velocity;
    public static VelocityTracker obtain() { active++; return new VelocityTracker(); }
    public void addMovement(MotionEvent e) { previous = current; current = e; }
    public void computeCurrentVelocity(int units, float limit) {
        float v = (current.getX() - previous.getX()) * units / (current.getEventTime() - previous.getEventTime());
        velocity = Math.max(-limit, Math.min(limit, v));
    }
    public float getXVelocity() { return velocity; }
    public void recycle() { active--; }
}
